"use strict";

const shelfStore = (() => {
  const DATABASE = "kotonoha-shelf";
  const LAYOUT = "layout";
  const BODIES = "bodies";
  const HEAD = "shelf";
  let connection;

  function open() {
    if (connection) return connection;
    connection = new Promise((resolve, reject) => {
      const request = indexedDB.open(DATABASE, 2);
      let blocked = false;
      request.onupgradeneeded = event => {
        if (event.oldVersion === 0) {
          const db = request.result;
          db.createObjectStore(LAYOUT);
          db.createObjectStore(BODIES, { keyPath: "id" });
        }
        // Version 2 keeps older tabs from writing a layout that omits synopses.
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => {
        blocked = true;
        reject(new Error("別の画面が保存領域を使用しています。"));
      };
      request.onsuccess = () => {
        const db = request.result;
        if (blocked) {
          db.close();
          return;
        }
        db.onversionchange = () => {
          db.close();
          connection = undefined;
        };
        db.onclose = () => { connection = undefined; };
        resolve(db);
      };
    }).catch(error => {
      connection = undefined;
      throw error;
    });
    return connection;
  }

  async function transact(mode, work) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([LAYOUT, BODIES], mode);
      let value;
      let failure;

      function handle(callback, result) {
        try {
          callback(result);
        } catch (error) {
          failure = error;
          tx.abort();
        }
      }

      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(failure ?? tx.error ?? new Error("保存領域の処理が中断されました。"));
      tx.onerror = event => { failure ??= event.target.error; };

      const whenReady = (request, callback) => {
        request.onsuccess = () => handle(callback, request.result);
      };
      handle(() => work(tx.objectStore(LAYOUT), tx.objectStore(BODIES), whenReady, result => { value = result; }));
    });
  }

  function itemMetadata({ id, title, synopsis }) {
    return synopsis ? { id, title, synopsis } : { id, title };
  }

  function mapStories(series, transform) {
    return series.map(book => ({
      ...itemMetadata(book),
      children: book.children.map(chapter => ({
        ...itemMetadata(chapter),
        children: chapter.children.map(transform)
      }))
    }));
  }

  function read(knownRevision) {
    return transact("readonly", (layout, bodies, whenReady, done) => {
      whenReady(layout.get(HEAD), head => {
        if (head === undefined) {
          done(null);
          return;
        }
        if (typeof head.revision !== "string" || head.version !== 1) {
          throw new Error("保存済みの本棚の形式が異なります。");
        }
        if (head.revision === knownRevision) {
          done({ revision: head.revision });
          return;
        }
        whenReady(bodies.getAll(), records => {
          const textById = new Map(records.map(({ id, body }) => [id, body]));
          const series = mapStories(head.series, story => ({
            ...itemMetadata(story),
            body: textById.get(story.id)
          }));
          done({ revision: head.revision, shelf: { version: head.version, series } });
        });
      });
    });
  }

  async function write(expectedRevision, shelf, changedStories, layoutChanged) {
    const revision = crypto.randomUUID();
    const records = [];
    const series = layoutChanged ? mapStories(shelf.series, itemMetadata) : undefined;

    if (changedStories.size) {
      for (const book of shelf.series) {
        for (const chapter of book.children) {
          for (const { id, body } of chapter.children) {
            if (changedStories.has(id)) records.push({ id, body });
          }
        }
      }
    }

    return transact("readwrite", (layout, bodies, whenReady, done) => {
      whenReady(layout.get(HEAD), head => {
        if ((head?.revision ?? null) !== expectedRevision) {
          const error = new Error("別の画面で本棚が更新されました。");
          error.name = "ShelfConflictError";
          throw error;
        }

        if (head && series) {
          const currentIds = new Set(series.flatMap(book => book.children.flatMap(chapter =>
            chapter.children.map(story => story.id))));
          for (const book of head.series) {
            for (const chapter of book.children) {
              for (const story of chapter.children) {
                if (!currentIds.has(story.id)) bodies.delete(story.id);
              }
            }
          }
        }

        for (const record of records) bodies.put(record);
        layout.put({ version: 1, revision, series: series ?? head?.series ?? [] }, HEAD);
        done(revision);
      });
    });
  }

  return { read, write };
})();
