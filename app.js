"use strict";

const LEGACY_KEY = "kotonoha-shelf.v1";
const LABEL = ["シリーズ", "章", "話"];
const ICON = ["▤", "▱", "≡"];
const number = new Intl.NumberFormat("ja-JP");
const byId = id => document.getElementById(id);
const tree = byId("tree");
const search = byId("search");
const content = byId("content");
const dialog = byId("dialog");
const dialogBody = byId("dialog-body");
const expanded = new Set();

let revision = null;
let ready = false;
let loading = false;
let legacyCopyAvailable = false;
let storageError = null;
let pendingLayout = false;
let pendingStories = new Set();
let saveTask = null;
let refreshPending = false;
let refreshing = false;
let updates = null;
try {
  if ("BroadcastChannel" in window) updates = new BroadcastChannel("kotonoha-shelf-updates");
} catch {
  // Returning to the app also checks for updates when this channel is unavailable.
}
let selection = null;
let toastTimer;
let shelf = { version: 1, series: [] };

function parseShelf(raw) {
  return validateShelf(JSON.parse(raw));
}

function validateShelf(data) {
  if (data?.version !== 1 || !Array.isArray(data.series)) throw new Error("形式が異なります");
  const ids = new Set();
  function validate(nodes, depth) {
    return nodes.map(node => {
      if (!node || typeof node.id !== "string" || !node.id || ids.has(node.id) ||
          typeof node.title !== "string" || !node.title.trim()) throw new Error("項目の形式が異なります");
      ids.add(node.id);
      const item = { id: node.id, title: node.title };
      if (typeof node.synopsis === "string" && node.synopsis) item.synopsis = node.synopsis;
      if (depth === 2) {
        if (typeof node.body !== "string") throw new Error("本文の形式が異なります");
        return { ...item, body: node.body };
      }
      if (!Array.isArray(node.children)) throw new Error("階層の形式が異なります");
      return { ...item, children: validate(node.children, depth + 1) };
    });
  }
  return { version: 1, series: validate(data.series, 0) };
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, action, className) {
  const node = element("button", text, className);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

function toast(message) {
  const region = byId("toast");
  clearTimeout(toastTimer);
  region.textContent = message;
  toastTimer = setTimeout(() => { region.textContent = ""; }, 3800);
}

function hasUnsavedChanges() {
  return Boolean(saveTask || pendingLayout || pendingStories.size);
}

function updateSaveStatus() {
  const unsaved = hasUnsavedChanges();
  let statusText = "自動保存済み";
  if (!ready) statusText = "旧版の保存内容";
  else if (unsaved) statusText = storageError ? "未保存" : "保存中…";
  for (const status of content.querySelectorAll("[data-save-status]")) {
    status.textContent = statusText;
  }

  const notice = byId("storage-notice");
  notice.hidden = !storageError;
  if (!storageError) return;

  const conflict = storageError.name === "ShelfConflictError";
  let message;
  if (!ready) {
    message = legacyCopyAvailable
      ? "保存領域を開けなかったため、旧版で保存した内容を表示しています。"
      : "端末の保存領域を開けませんでした。";
  } else if (conflict) {
    message = unsaved
      ? "別の画面で本棚が変わりました。この画面の変更を書き出してから開き直してください。"
      : "保存領域が変わりました。本棚を開き直してください。";
  } else if (storageError.name === "QuotaExceededError") {
    message = "端末の保存容量が足りません。原稿を書き出すか、空き容量を確保して再試行してください。";
  } else {
    message = unsaved
      ? "自動保存できませんでした。再試行するか、編集中の原稿を書き出せます。"
      : "保存済みの本棚を読み込み直せませんでした。";
  }

  byId("storage-message").textContent = message;
  byId("retry-storage").hidden = ready && conflict;
  byId("emergency-backup").hidden = !ready && !legacyCopyAvailable;
}

function storyIds(data) {
  return new Set(entries(data.series).filter(item => item.depth === 2).map(item => item.node.id));
}

function readLegacyShelf() {
  const raw = localStorage.getItem(LEGACY_KEY);
  return raw === null ? null : parseShelf(raw);
}

async function loadShelf() {
  if (loading) return;
  loading = true;
  storageError = null;
  render();

  let legacy = null;
  try {
    let stored = await shelfStore.read();
    if (!stored) {
      legacy = readLegacyShelf();
      if (legacy) {
        try {
          const migrated = await shelfStore.write(null, legacy, storyIds(legacy), true);
          stored = { revision: migrated, shelf: legacy };
        } catch (error) {
          if (error.name !== "ShelfConflictError") throw error;
          stored = await shelfStore.read();
          if (!stored) throw error;
        }
      }
    }
    if (stored) {
      shelf = validateShelf(stored.shelf);
      revision = stored.revision;
    }
    ready = true;
  } catch (error) {
    storageError = error;
    try {
      legacy ??= readLegacyShelf();
    } catch {
      // An unavailable or invalid legacy copy cannot be used for recovery.
    }
    legacyCopyAvailable = Boolean(legacy);
    if (legacy) shelf = legacy;
  } finally {
    loading = false;
    render();
    refreshShelf();
  }
}

function save(stories = [], layoutChanged = true) {
  pendingLayout ||= layoutChanged;
  for (const { id } of stories) pendingStories.add(id);
  return flushChanges();
}

function flushChanges() {
  if (saveTask) return saveTask;
  if (storageError?.name === "ShelfConflictError") {
    updateSaveStatus();
    return Promise.resolve(false);
  }
  storageError = null;
  saveTask = writeChanges();
  updateSaveStatus();
  return saveTask;
}

async function writeChanges() {
  try {
    while (pendingLayout || pendingStories.size) {
      const layoutChanged = pendingLayout;
      const stories = pendingStories;
      pendingLayout = false;
      pendingStories = new Set();
      try {
        revision = await shelfStore.write(revision, shelf, stories, layoutChanged);
      } catch (error) {
        pendingLayout ||= layoutChanged;
        for (const id of stories) pendingStories.add(id);
        throw error;
      }
      updates?.postMessage(revision);
    }
    return true;
  } catch (error) {
    storageError = error;
    return false;
  } finally {
    saveTask = null;
    updateSaveStatus();
    refreshShelf();
  }
}

function requestRefresh() {
  refreshPending = true;
  refreshShelf();
}

async function refreshShelf() {
  if (!refreshPending || !ready || refreshing || hasUnsavedChanges() || dialog.open) return;
  const knownRevision = revision;
  refreshPending = false;
  refreshing = true;
  try {
    const latest = await shelfStore.read(knownRevision);
    if (revision !== knownRevision || hasUnsavedChanges() || dialog.open) {
      refreshPending = true;
      return;
    }
    if (latest?.shelf) {
      shelf = validateShelf(latest.shelf);
      revision = latest.revision;
      storageError = null;
      render();
    } else if (!latest && knownRevision !== null) {
      const error = new Error("保存領域が変わりました。");
      error.name = "ShelfConflictError";
      throw error;
    } else if (storageError) {
      storageError = null;
      updateSaveStatus();
    }
  } catch (error) {
    storageError = error;
    updateSaveStatus();
  } finally {
    refreshing = false;
    if (refreshPending) refreshShelf();
  }
}

updates?.addEventListener("message", requestRefresh);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") requestRefresh();
});
dialog.addEventListener("close", refreshShelf);
byId("retry-storage").addEventListener("click", () => {
  if (!ready) loadShelf();
  else if (hasUnsavedChanges()) flushChanges();
  else requestRefresh();
});
byId("emergency-backup").addEventListener("click", exportBackup);

window.addEventListener("beforeunload", event => {
  if (hasUnsavedChanges()) {
    event.preventDefault();
    event.returnValue = "";
  }
});

function entries(nodes = shelf.series, parent = [], result = []) {
  for (const node of nodes) {
    const path = [...parent, node];
    result.push({ node, path, depth: parent.length, siblings: nodes });
    if (node.children) entries(node.children, path, result);
  }
  return result;
}

function metrics(node) {
  if (node.body !== undefined) return { chars: count(node.body), chapters: 0, stories: 1 };
  return node.children.reduce((total, child) => {
    const childMetrics = metrics(child);
    total.chars += childMetrics.chars;
    total.chapters += child.body === undefined ? 1 : 0;
    total.stories += childMetrics.stories;
    return total;
  }, { chars: 0, chapters: 0, stories: 0 });
}

function count(text) {
  let length = 0;
  for (const character of text) {
    if (character !== "\n" && character !== "\r") length++;
  }
  return length;
}

function summary(node, depth) {
  const { chars, chapters, stories } = metrics(node);
  const parts = [];
  if (depth === 0) parts.push(number.format(chapters) + "章");
  if (depth < 2) parts.push(number.format(stories) + "話");
  parts.push(number.format(chars) + "字");
  return parts.join(" · ");
}

function openItem(id) {
  selection = id;
  const item = entries().find(entry => entry.node.id === id);
  if (item) item.path.slice(0, -1).forEach(node => expanded.add(node.id));
  render();
  byId("workspace").focus({ preventScroll: true });
  if (window.matchMedia("(max-width: 680px)").matches) {
    byId("workspace").scrollIntoView({ block: "start" });
  }
}

function makeTree(nodes, depth = 0) {
  const list = element("ul", undefined, "tree-list");
  for (const node of nodes) {
    const item = element("li");
    const row = element("div", undefined, "tree-row");
    const isOpen = expanded.has(node.id);
    if (node.children?.length) {
      const toggle = button(isOpen ? "▾" : "▸", () => {
        if (isOpen) expanded.delete(node.id);
        else expanded.add(node.id);
        renderShelf();
        tree.querySelectorAll(".twisty").forEach(control => {
          if (control.dataset.id === node.id) control.focus();
        });
      }, "twisty");
      toggle.dataset.id = node.id;
      toggle.setAttribute("aria-expanded", String(isOpen));
      toggle.setAttribute("aria-label", node.title + (isOpen ? "を閉じる" : "を展開"));
      row.append(toggle);
    } else row.append(element("span", undefined, "leaf-space"));
    const control = button(undefined, () => {
      if (node.children) expanded.add(node.id);
      openItem(node.id);
    }, "node");
    const icon = element("span", ICON[depth], "node-icon");
    icon.setAttribute("aria-hidden", "true");
    control.append(icon, document.createTextNode(node.title));
    if (node.id === selection) control.setAttribute("aria-current", "page");
    row.append(control);
    item.append(row);
    if (node.children?.length && isOpen) item.append(makeTree(node.children, depth + 1));
    list.append(item);
  }
  return list;
}

function normalized(value) {
  return value.normalize("NFKC").toLocaleLowerCase("ja");
}

function renderShelf() {
  const all = entries();
  const stories = all.filter(item => item.depth === 2).length;
  byId("random").disabled = stories === 0;
  tree.replaceChildren();
  const query = normalized(search.value.trim());
  if (!query) {
    byId("shelf-count").textContent = number.format(shelf.series.length) + "シリーズ · " + number.format(stories) + "話";
    if (shelf.series.length) tree.append(makeTree(shelf.series));
    return;
  }
  const matches = all.filter(({ node }) => normalized(node.title).includes(query) ||
    (node.body !== undefined && normalized(node.body).includes(query)));
  byId("shelf-count").textContent = "検索結果 " + number.format(matches.length) + "件";
  if (!matches.length) tree.append(element("p", "一致する項目がありません。", "empty"));
  for (const { node, path, depth } of matches) {
    const result = button(undefined, () => openItem(node.id), "search-result");
    result.append(element("span", LABEL[depth] + (depth ? " · " + path.slice(0, -1).map(part => part.title).join(" › ") : ""), "result-path"));
    result.append(element("span", node.title));
    const position = node.body === undefined ? -1 : normalized(node.body).indexOf(query);
    if (position >= 0) {
      const start = Math.max(0, position - 16);
      const snippet = node.body.slice(start, position + query.length + 35).replace(/\s+/gu, " ");
      result.append(element("span", (start ? "…" : "") + snippet + "…", "result-snippet"));
    }
    tree.append(result);
  }
}

function renderHome() {
  const hero = element("div", undefined, "hero");
  const intro = element("div");
  intro.append(element("h2", "自分だけの書架"),
    element("p", "シリーズ、章、話に分けて、文章をまとめておけます。"));
  if (ready) intro.append(button("＋ シリーズを作る", () => titleDialog(), "primary"));
  const art = element("div", undefined, "book-art");
  art.setAttribute("aria-hidden", "true");
  art.append(element("i"), element("i"), element("i"));
  hero.append(intro, art);
  content.append(hero);
  if (!shelf.series.length) return;
  const overview = element("section", undefined, "overview");
  overview.append(element("h3", "シリーズ一覧"), cards(shelf.series, 0));
  content.append(overview);
}

function cards(nodes, depth) {
  const group = element("div", undefined, "cards");
  for (const node of nodes) {
    const card = button(node.title, () => openItem(node.id), "card");
    card.append(element("span", summary(node, depth)));
    group.append(card);
  }
  return group;
}

function renderItem(item) {
  const { node, path, depth, siblings } = item;
  const breadcrumbs = element("nav", undefined, "breadcrumbs");
  breadcrumbs.setAttribute("aria-label", "現在の場所");
  breadcrumbs.append(button("本棚", () => openItem(null)));
  for (const parent of path.slice(0, -1)) {
    breadcrumbs.append(element("span", "›"), button(parent.title, () => openItem(parent.id)));
  }
  const header = element("header", undefined, "page-header");
  header.append(element("span", LABEL[depth], "eyebrow"), element("h2", node.title));
  const meta = element("p", summary(node, depth), "meta");
  header.append(meta);
  const actions = element("div", undefined, "actions");
  if (ready && depth < 2) actions.append(button("＋ " + LABEL[depth + 1], () => titleDialog(item), "primary"));
  if (ready && depth === 1) actions.append(button("Markdownで話を追加", () => bulkDialog(node)));
  const copy = button(depth === 2 ? "本文をコピー" : LABEL[depth] + "をコピー", () => copyText(item));
  if (depth === 2) copy.disabled = !node.body.length;
  else copy.disabled = metrics(node).stories === 0;
  actions.append(copy);
  const random = button("ここからランダム", () => openRandom(node.id));
  if (depth < 2 && metrics(node).stories) actions.append(random);
  if (ready) actions.append(button("整理", () => organize(item, siblings.indexOf(node))));
  header.append(actions);
  content.append(breadcrumbs, header, synopsisField(node));

  if (depth < 2) {
    if (node.children.length) content.append(cards(node.children, depth + 1));
    else content.append(element("p", "まだ" + LABEL[depth + 1] + "がありません。", "empty"));
    return;
  }
  const label = element("label", "本文", "editor-label");
  label.htmlFor = "body-input";
  const input = element("textarea");
  input.id = "body-input";
  input.readOnly = !ready;
  input.placeholder = "ここに文章を貼り付けるか、直接入力できます。";
  input.value = node.body;
  const footer = element("div", undefined, "editor-footer");
  const status = element("span");
  status.dataset.saveStatus = "";
  footer.append(status, element("span", "文字数は空白を含み、改行を除きます。"));
  content.append(label, input, footer);
  input.addEventListener("input", () => {
    node.body = input.value;
    meta.textContent = summary(node, depth);
    copy.disabled = !node.body.length;
    save([node], false);
    if (search.value.trim()) renderShelf();
  });
}

function synopsisField(node) {
  const section = element("div", undefined, "synopsis");
  const heading = element("div", undefined, "synopsis-heading");
  const label = element("label", "あらすじ・メモ");
  label.htmlFor = "synopsis-input";
  const status = element("span", undefined, "synopsis-status");
  status.dataset.saveStatus = "";
  heading.append(label, status);
  const input = element("textarea");
  input.id = "synopsis-input";
  input.rows = 2;
  input.placeholder = "短いあらすじやメモを入力";
  input.value = node.synopsis ?? "";
  input.readOnly = !ready;
  input.addEventListener("input", () => {
    if (input.value) node.synopsis = input.value;
    else delete node.synopsis;
    save();
  });
  section.append(heading, input);
  return section;
}

function render() {
  byId("add-series").disabled = !ready;
  byId("backup").disabled = loading || (!ready && !legacyCopyAvailable);
  search.disabled = loading || (!ready && !legacyCopyAvailable);
  renderShelf();
  content.replaceChildren();
  if (loading) {
    content.append(element("p", "本棚を読み込み中…", "empty"));
  } else if (ready || legacyCopyAvailable) {
    const item = entries().find(entry => entry.node.id === selection);
    if (item) renderItem(item);
    else renderHome();
  }
  updateSaveStatus();
}

function showDialog(title, ...children) {
  byId("dialog-title").textContent = title;
  dialogBody.replaceChildren(...children);
  if (!dialog.open) dialog.showModal();
}

function titleDialog(parent, editing) {
  const depth = editing ? editing.depth : parent ? parent.depth + 1 : 0;
  const form = element("form");
  const label = element("label", "タイトル");
  label.htmlFor = "item-title";
  const input = element("input");
  input.id = "item-title";
  input.required = true;
  input.value = editing?.node.title ?? "";
  input.addEventListener("input", () => input.setCustomValidity(""));
  const submit = element("button", editing ? "保存" : "作成", "primary");
  submit.type = "submit";
  const actions = element("div", undefined, "dialog-actions");
  actions.append(button("キャンセル", () => dialog.close()), submit);
  form.append(label, input, actions);
  form.addEventListener("submit", event => {
    event.preventDefault();
    const title = input.value.trim();
    if (!title) {
      input.setCustomValidity("タイトルを入力してください。");
      input.reportValidity();
      return;
    }
    let node = editing?.node;
    if (node) node.title = title;
    else {
      node = { id: crypto.randomUUID(), title };
      if (depth === 2) node.body = "";
      else node.children = [];
      (parent ? parent.node.children : shelf.series).push(node);
    }
    search.value = "";
    save(!editing && depth === 2 ? [node] : []);
    dialog.close();
    openItem(node.id);
  });
  showDialog(LABEL[depth] + (editing ? "の名前を変更" : "を作成"), form);
  input.focus();
  if (editing) input.select();
}

function parseMarkdownStories(source) {
  const stories = [];
  let current = null;
  let level;
  let fence;
  for (const line of source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      current.lines.push(line);
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = undefined;
      }
      continue;
    }

    const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/.exec(line);
    if (heading && (level === undefined || heading[1].length === level)) {
      const title = (heading[2] ?? "").replace(/(?:^|[ \t]+)#+[ \t]*$/, "").trim();
      if (!title) throw new Error("見出しに話のタイトルを入力してください。");
      level = heading[1].length;
      current = { title, lines: [] };
      stories.push(current);
      continue;
    }
    if (!current) {
      if (line.trim()) throw new Error("最初の行を「# 話のタイトル」の形で書いてください。");
      continue;
    }
    current.lines.push(line);
    if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) fence = marker[1];
  }

  if (!stories.length) throw new Error("「# 話のタイトル」と本文を入力してください。");
  if (fence) throw new Error("閉じていないコードブロックがあります。閉じてから確認してください。");
  return stories.map(({ title, lines }) => {
    let first = 0;
    let last = lines.length;
    while (first < last && !lines[first].trim()) first++;
    while (last > first && !lines[last - 1].trim()) last--;
    return { title, body: lines.slice(first, last).join("\n") };
  });
}

function bulkDialog(chapter, draft = "") {
  const form = element("form");
  const hint = element("p", "「# タイトル」の次の行から本文を書きます。同じ数の # で始まる見出しが、次の話の区切りになります。");
  const label = element("label", "Markdown");
  const input = element("textarea");
  input.id = "bulk-markdown";
  input.rows = 12;
  input.placeholder = "# 第1話 朝\n\n窓を開けた。\n\n# 第2話 夜\n\n星が見えた。";
  input.value = draft;
  label.htmlFor = input.id;
  const error = element("p", "", "bulk-error");
  error.setAttribute("role", "alert");
  input.addEventListener("input", () => { error.textContent = ""; });
  const actions = element("div", undefined, "dialog-actions");
  const preview = element("button", "内容を確認", "primary");
  preview.type = "submit";
  actions.append(button("キャンセル", () => dialog.close()), preview);
  form.append(hint, label, input, error, actions);
  form.addEventListener("submit", event => {
    event.preventDefault();
    let stories;
    try {
      stories = parseMarkdownStories(input.value);
    } catch (failure) {
      error.textContent = failure.message;
      input.focus();
      return;
    }

    const list = element("ol", undefined, "bulk-list");
    for (const story of stories) {
      const row = element("li");
      row.append(element("strong", story.title),
        element("span", story.body ? number.format(count(story.body)) + "字" : "本文なし"));
      list.append(row);
    }
    const edit = button("入力に戻る", () => bulkDialog(chapter, input.value));
    const add = button(number.format(stories.length) + "話を追加", async () => {
      const newStories = stories.map(story => ({ id: crypto.randomUUID(), ...story }));
      for (const story of newStories) chapter.children.push(story);
      expanded.add(chapter.id);
      const saved = save(newStories);
      dialog.close();
      openItem(chapter.id);
      if (await saved) toast(number.format(newStories.length) + "話を追加しました。");
    }, "primary");
    const controls = element("div", undefined, "dialog-actions");
    controls.append(edit, add);
    showDialog("追加する話を確認", element("p", "「" + chapter.title + "」の末尾に追加します。"), list, controls);
    edit.focus();
  });
  showDialog("Markdownで話を追加", form);
  input.focus();
}

function organize(item, index) {
  const { node, depth, path, siblings } = item;
  function move(delta) {
    siblings.splice(index, 1);
    siblings.splice(index + delta, 0, node);
    save();
    dialog.close();
    openItem(node.id);
  }
  const up = button("前へ移動", () => move(-1));
  const down = button("後ろへ移動", () => move(1));
  up.disabled = index === 0;
  down.disabled = index === siblings.length - 1;
  const actions = element("div", undefined, "actions");
  actions.append(button("名前を変更", () => titleDialog(null, item)), up, down,
    button("削除…", () => {
      const descendants = metrics(node).stories;
      const details = depth < 2 && descendants ? "（中の" + number.format(descendants) + "話を含む）" : "";
      confirmAction("削除しますか？", "「" + node.title + "」" + details + "を削除します。", "削除", () => {
        siblings.splice(index, 1);
        save();
        openItem(path.at(-2)?.id ?? null);
      });
    }));
  showDialog(LABEL[depth] + "を整理", actions);
}

function confirmAction(title, description, actionLabel, action) {
  const actions = element("div", undefined, "dialog-actions");
  const cancel = button("キャンセル", () => dialog.close());
  actions.append(cancel, button(actionLabel, () => { dialog.close(); action(); }, "danger"));
  showDialog(title, element("p", description), actions);
  cancel.focus();
}

function clipboardContent(node, depth) {
  if (depth === 2) return node.body;
  function outline(part, level) {
    const heading = "#".repeat(level + 1) + " " + part.title;
    if (part.body !== undefined) return part.body ? heading + "\n\n" + part.body : heading;
    return [heading, ...part.children.map(child => outline(child, level + 1))].join("\n\n");
  }
  return outline(node, 0);
}

async function copyText({ node, depth }) {
  const value = clipboardContent(node, depth);
  try {
    await navigator.clipboard.writeText(value);
    toast(LABEL[depth] + "をコピーしました。");
  } catch {
    const field = element("textarea");
    field.rows = 10;
    field.readOnly = true;
    field.value = value;
    field.setAttribute("aria-label", "コピーする文章");
    showDialog("コピーする文章", element("p", "下の文章を選択してコピーできます。"), field);
    field.focus();
    field.select();
  }
}

function openRandom(scope) {
  const candidates = entries().filter(item => item.depth === 2 &&
    (!scope || item.path.some(node => node.id === scope)));
  if (!candidates.length) return;
  const alternatives = candidates.length > 1 ? candidates.filter(item => item.node.id !== selection) : candidates;
  openItem(alternatives[Math.floor(Math.random() * alternatives.length)].node.id);
}

function exportBackup() {
  const file = new Blob([JSON.stringify(shelf, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(file);
  const link = element("a");
  const today = new Date();
  const date = [today.getFullYear(), today.getMonth() + 1, today.getDate()].map(value => String(value).padStart(2, "0")).join("-");
  link.href = url;
  link.download = "kotonoha-backup-" + date + ".json";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  dialog.close();
}

byId("backup").addEventListener("click", () => {
  const controls = element("div", undefined, "actions");
  controls.append(button("書き出す", exportBackup, "primary"));
  if (ready) controls.append(button("読み込む…", () => byId("import-file").click()));
  showDialog("バックアップ", element("p", "本棚のデータはこのブラウザに保存されます。別の端末やブラウザに移すときは、JSONを書き出して読み込んでください。"), controls);
});

byId("import-file").addEventListener("change", async event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file) return;
  let restored;
  try {
    restored = parseShelf(await file.text());
  } catch {
    toast("本棚のバックアップとして読み込めませんでした。");
    return;
  }
  confirmAction("バックアップを読み込みますか？", "現在の本棚を、選んだファイルの内容に置き換えます。", "置き換える", async () => {
    shelf = restored;
    expanded.clear();
    selection = null;
    search.value = "";
    const saved = save(entries().filter(item => item.depth === 2).map(item => item.node));
    render();
    if (await saved) toast("バックアップを読み込みました。");
  });
});

byId("add-series").addEventListener("click", () => titleDialog());
byId("random").addEventListener("click", () => openRandom());
search.addEventListener("input", renderShelf);
loadShelf();
