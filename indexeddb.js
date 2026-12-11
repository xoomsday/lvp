const DB_NAME = 'lvp_db';
const DB_VERSION = 3;

export const DEFAULT_PLAYLIST = 'default';

let db = null;

function reqToPromise(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

function txDone(tx) {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error || new DOMException('Transaction aborted', 'AbortError'));
        tx.onerror = () => reject(tx.error);
    });
}

function requireDb() {
    if (!db) {
        throw new Error('Database not initialized');
    }
    return db;
}

export async function openDb() {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = (event) => {
        const upgradeDb = event.target.result;
        if (event.oldVersion < DB_VERSION) {
            for (const name of Array.from(upgradeDb.objectStoreNames)) {
                upgradeDb.deleteObjectStore(name);
            }
            upgradeDb.createObjectStore('items', { keyPath: 'id' });
            upgradeDb.createObjectStore('blobs', { keyPath: 'id' });
            upgradeDb.createObjectStore('playlists', { keyPath: 'name' });
        }
    };
    db = await reqToPromise(request);

    const tx = db.transaction(['playlists'], 'readwrite');
    const store = tx.objectStore('playlists');
    store.get(DEFAULT_PLAYLIST).onsuccess = (event) => {
        if (!event.target.result) {
            store.put({ name: DEFAULT_PLAYLIST, itemIds: [], focusId: null });
        }
    };
    await txDone(tx);
}

export async function listPlaylists() {
    const tx = requireDb().transaction(['playlists'], 'readonly');
    const keys = await reqToPromise(tx.objectStore('playlists').getAllKeys());
    return keys.sort();
}

export async function loadPlaylist(name) {
    const tx = requireDb().transaction(['playlists', 'items'], 'readonly');
    const playlistStore = tx.objectStore('playlists');
    const itemStore = tx.objectStore('items');

    let result = null;
    playlistStore.get(name).onsuccess = (event) => {
        const playlist = event.target.result;
        if (!playlist) {
            return;
        }
        const ordered = new Array(playlist.itemIds.length);
        playlist.itemIds.forEach((id, index) => {
            itemStore.get(id).onsuccess = (itemEvent) => {
                ordered[index] = itemEvent.target.result || null;
            };
        });
        result = { playlist, ordered };
    };

    await txDone(tx);
    if (!result) {
        return null;
    }
    const items = result.ordered.filter(Boolean);
    const validIds = new Set(items.map((item) => item.id));
    const focusId = validIds.has(result.playlist.focusId)
        ? result.playlist.focusId
        : (items[0]?.id ?? null);
    return { name: result.playlist.name, focusId, items };
}

export async function createPlaylist(name) {
    const tx = requireDb().transaction(['playlists'], 'readwrite');
    tx.objectStore('playlists').add({ name, itemIds: [], focusId: null });
    await txDone(tx);
}

export async function renamePlaylist(oldName, newName) {
    if (oldName === DEFAULT_PLAYLIST || oldName === newName) {
        return;
    }
    const tx = requireDb().transaction(['playlists'], 'readwrite');
    const store = tx.objectStore('playlists');
    store.get(oldName).onsuccess = (event) => {
        const playlist = event.target.result;
        if (playlist) {
            playlist.name = newName;
            store.put(playlist);
            store.delete(oldName);
        }
    };
    await txDone(tx);
}

export async function deletePlaylist(name) {
    if (name === DEFAULT_PLAYLIST) {
        return;
    }
    const tx = requireDb().transaction(['playlists', 'items', 'blobs'], 'readwrite');
    const playlistStore = tx.objectStore('playlists');
    const itemStore = tx.objectStore('items');
    const blobStore = tx.objectStore('blobs');

    playlistStore.get(name).onsuccess = (event) => {
        const playlist = event.target.result;
        if (!playlist) {
            return;
        }
        for (const id of playlist.itemIds) {
            itemStore.delete(id);
            blobStore.delete(id);
        }
        playlistStore.delete(name);
    };
    await txDone(tx);
}

export async function savePlaylistOrder(name, itemIds, focusId) {
    const tx = requireDb().transaction(['playlists'], 'readwrite');
    tx.objectStore('playlists').put({ name, itemIds, focusId });
    await txDone(tx);
}

export async function addHandleItems(playlistName, handles) {
    if (handles.length === 0) {
        return [];
    }
    const newItems = handles.map((handle) => ({
        id: crypto.randomUUID(),
        name: handle.name,
        size: null,
        saved: false,
        handle,
        lastPlayedTime: null,
        lastPlaybackPosition: 0,
        marks: [],
    }));

    const tx = requireDb().transaction(['items', 'playlists'], 'readwrite');
    const itemStore = tx.objectStore('items');
    const playlistStore = tx.objectStore('playlists');

    for (const item of newItems) {
        itemStore.put(item);
    }

    playlistStore.get(playlistName).onsuccess = (event) => {
        const playlist = event.target.result || { name: playlistName, itemIds: [], focusId: null };
        for (const item of newItems) {
            playlist.itemIds.push(item.id);
        }
        if (!playlist.focusId && newItems.length > 0) {
            playlist.focusId = newItems[0].id;
        }
        playlistStore.put(playlist);
    };

    await txDone(tx);
    return newItems;
}

export async function removeItems(playlistName, removeIds) {
    const removeSet = new Set(removeIds);
    const tx = requireDb().transaction(['playlists', 'items', 'blobs'], 'readwrite');
    const playlistStore = tx.objectStore('playlists');
    const itemStore = tx.objectStore('items');
    const blobStore = tx.objectStore('blobs');

    for (const id of removeSet) {
        itemStore.delete(id);
        blobStore.delete(id);
    }

    playlistStore.get(playlistName).onsuccess = (event) => {
        const playlist = event.target.result;
        if (!playlist) {
            return;
        }
        playlist.itemIds = playlist.itemIds.filter((id) => !removeSet.has(id));
        if (removeSet.has(playlist.focusId)) {
            playlist.focusId = null;
        }
        playlistStore.put(playlist);
    };

    await txDone(tx);
}

export async function moveItems(fromName, toName, moveIds) {
    if (fromName === toName || moveIds.length === 0) {
        return;
    }
    const moveSet = new Set(moveIds);
    const tx = requireDb().transaction(['playlists'], 'readwrite');
    const store = tx.objectStore('playlists');

    store.get(fromName).onsuccess = (event) => {
        const source = event.target.result;
        if (!source) {
            return;
        }
        const orderedMoved = source.itemIds.filter((id) => moveSet.has(id));
        source.itemIds = source.itemIds.filter((id) => !moveSet.has(id));
        if (moveSet.has(source.focusId)) {
            source.focusId = null;
        }
        store.put(source);

        store.get(toName).onsuccess = (targetEvent) => {
            const target = targetEvent.target.result || { name: toName, itemIds: [], focusId: null };
            target.itemIds.push(...orderedMoved);
            if (!target.focusId && orderedMoved.length > 0) {
                target.focusId = orderedMoved[0];
            }
            store.put(target);
        };
    };

    await txDone(tx);
}

export async function saveItemBlob(id, file) {
    const tx = requireDb().transaction(['items', 'blobs'], 'readwrite');
    const itemStore = tx.objectStore('items');
    const blobStore = tx.objectStore('blobs');

    let updatedItem = null;
    itemStore.get(id).onsuccess = (event) => {
        const item = event.target.result;
        if (!item) {
            return;
        }
        blobStore.put({ id, file });
        updatedItem = {
            ...item,
            saved: true,
            size: file.size,
            handle: null,
        };
        itemStore.put(updatedItem);
    };

    await txDone(tx);
    if (!updatedItem) {
        return null;
    }
    // Read back from IndexedDB so callers hold a DB-backed File reference.
    const storedFile = await getItemBlob(id);
    return { item: updatedItem, file: storedFile };
}

export async function getItemBlob(id) {
    const tx = requireDb().transaction(['blobs'], 'readonly');
    const record = await reqToPromise(tx.objectStore('blobs').get(id));
    return record?.file ?? null;
}

export async function updateItem(id, patch) {
    if (!db || !id) {
        return;
    }
    const tx = db.transaction(['items'], 'readwrite');
    const store = tx.objectStore('items');
    store.get(id).onsuccess = (event) => {
        const item = event.target.result;
        if (item) {
            store.put({ ...item, ...patch });
        }
    };
    await txDone(tx);
}
