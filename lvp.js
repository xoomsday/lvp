import {
    DEFAULT_PLAYLIST,
    addHandleItems,
    createPlaylist,
    deletePlaylist,
    getItemBlob,
    listPlaylists,
    loadPlaylist,
    moveItems,
    openDb,
    removeItems,
    renamePlaylist,
    saveItemBlob,
    savePlaylistOrder,
    updateItem,
} from './indexeddb.js';

const APP_TITLE = 'Local Video Player';
const LAST_PLAYLIST_KEY = 'last_playlist';
const OVERLAY_TIMEOUT_MS = 5000;
const SCROLL_THRESHOLD_PX = 50;
const SCROLL_SPEED_PX = 10;

const VIDEO_PICKER_OPTIONS = {
    multiple: true,
    types: [{
        description: 'Videos',
        accept: {
            'video/*': ['.mp4', '.mov', '.avi', '.mkv', '.webm'],
        },
    }],
};

const dom = {};
const handledTracks = new WeakSet();

const state = {
    mode: 'playlist',          // 'playlist' | 'video'
    modal: null,               // null | 'help' | 'move'
    playlists: [],
    playlistName: DEFAULT_PLAYLIST,
    items: [],
    selectedIds: new Set(),
    focusId: null,
    anchorId: null,
    lastRemovedIndex: -1,
    savingStatus: new Map(),   // itemId -> 'saving' | 'error'
    fileCache: new Map(),      // itemId -> File
    pendingMoveIds: [],
    playingId: null,
    objectUrl: null,
    loop: false,
    lastTime: -1,
    willEndAtTime: null,
    overlayTimeout: null,
    hideControlsTimeout: null,
    scrollFrame: null,
    loadSeq: 0,
    playSeq: 0,
    selectPointerActive: false,
    videoPointerDown: false,
    videoControlUsed: false,
};

function cacheDom() {
    dom.video = document.getElementById('video');
    dom.videoPane = document.getElementById('videopane');
    dom.playList = document.getElementById('playlist');
    dom.playListPane = document.getElementById('playlistpane');
    dom.tools = document.getElementById('tools');
    dom.playlistSelect = document.getElementById('playlistSelect');
    dom.playlistNewBtn = document.getElementById('playlistNewBtn');
    dom.playlistRenameBtn = document.getElementById('playlistRenameBtn');
    dom.playlistDeleteBtn = document.getElementById('playlistDeleteBtn');
    dom.openBtn = document.getElementById('openBtn');
    dom.playBtn = document.getElementById('playBtn');
    dom.saveBtn = document.getElementById('saveBtn');
    dom.moveBtn = document.getElementById('moveBtn');
    dom.removeBtn = document.getElementById('removeBtn');
    dom.speedLabel = document.getElementById('speedLabel');
    dom.loopLabel = document.getElementById('loopLabel');
    dom.abLabel = document.getElementById('abLabel');
    dom.titleLabel = document.getElementById('titleLabel');
    dom.timeLabel = document.getElementById('timeLabel');
    dom.aspectLabel = document.getElementById('aspectLabel');
    dom.sizeLabel = document.getElementById('sizeLabel');
    dom.labels = Array.from(document.getElementsByClassName('labelstring'));
    dom.helpModal = document.getElementById('help-modal');
    dom.helpCloseBtn = dom.helpModal.querySelector('.close-button');
    dom.playlistShortcuts = document.getElementById('playlist-shortcuts');
    dom.videoShortcuts = document.getElementById('video-shortcuts');
    dom.moveModal = document.getElementById('move-modal');
    dom.moveModalCloseBtn = document.getElementById('moveModalCloseBtn');
    dom.moveCancelBtn = document.getElementById('moveCancelBtn');
    dom.moveConfirmBtn = document.getElementById('moveConfirmBtn');
    dom.movePlaylistSelect = document.getElementById('movePlaylistSelect');
}

function getItemIndex(id) {
    return state.items.findIndex((item) => item.id === id);
}

function getPlayingItem() {
    if (!state.playingId) {
        return null;
    }
    return state.items.find((item) => item.id === state.playingId) ?? null;
}

function prettyFilename(filename) {
    return filename.replace(/\.[a-z0-9]+$/i, '');
}

function prettyFilesize(size) {
    const kilo = 1024;
    const units = ['bytes', 'KB', 'MB', 'GB'];
    let scale = 1;
    let unitIndex = 0;
    while (unitIndex < units.length - 1 && scale * kilo < size) {
        scale *= kilo;
        unitIndex++;
    }
    return `${(size / scale).toFixed(2)}${units[unitIndex]}`;
}

function formatLastPlayed(timestamp) {
    return timestamp
        ? `Last played: ${new Date(timestamp).toLocaleString()}`
        : 'Not played yet';
}

function toHHMMSS(rawSeconds) {
    const secNum = Math.max(0, Math.floor(Number.isFinite(rawSeconds) ? rawSeconds : 0));
    const hours = Math.floor(secNum / 3600);
    const minutes = Math.floor((secNum % 3600) / 60);
    const seconds = secNum % 60;
    const mm = String(minutes).padStart(2, '0');
    const ss = String(seconds).padStart(2, '0');
    if (hours === 0) {
        return `${mm}:${ss}`;
    }
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}`;
}

function reduceRatio(a, b) {
    let x = a;
    let y = b;
    while (y) {
        [x, y] = [y, x % y];
    }
    return [a / x, b / x];
}

function ratioString(a, b) {
    if (!a || !b) {
        return '';
    }
    const fuzz = [0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5];
    const target = a / b;
    let best = null;
    let bestDiff = Infinity;

    for (const xf of fuzz) {
        for (const yf of fuzz) {
            if (a + xf <= 0 || b + yf <= 0) {
                continue;
            }
            const candidate = reduceRatio(a + xf, b + yf);
            if (candidate[0] + candidate[1] >= 32) {
                continue;
            }
            const diff = Math.abs(target - candidate[0] / candidate[1]);
            if (diff < bestDiff) {
                best = candidate;
                bestDiff = diff;
            }
        }
    }
    return best ? `${best[0]}:${best[1]}` : `${a}:${b}`;
}

function setApplicationTitle(title) {
    document.title = title || APP_TITLE;
}

function savingGlyph(item) {
    const status = state.savingStatus.get(item.id);
    if (status === 'saving') {
        return '⏳';
    }
    if (status === 'error') {
        return '❗';
    }
    return item.saved ? '✅' : '';
}

function renderPlaylist() {
    const fragment = document.createDocumentFragment();
    for (const item of state.items) {
        const row = document.createElement('div');
        row.className = 'playlist-item';
        row.dataset.id = item.id;
        row.draggable = true;
        if (state.selectedIds.has(item.id)) {
            row.classList.add('selected');
        }
        if (state.focusId === item.id) {
            row.classList.add('focused');
        }

        const saving = document.createElement('div');
        saving.className = 'saving';
        saving.textContent = savingGlyph(item);

        const name = document.createElement('div');
        name.className = 'filename';
        const sizeText = item.size !== null ? prettyFilesize(item.size) : 'file';
        name.textContent = `${prettyFilename(item.name)} (${sizeText})`;

        const lastPlayed = document.createElement('div');
        lastPlayed.className = 'last-played';
        lastPlayed.textContent = formatLastPlayed(item.lastPlayedTime);

        row.append(saving, name, lastPlayed);
        fragment.appendChild(row);
    }
    dom.playList.replaceChildren(fragment);
}

function syncRowClasses() {
    for (const row of dom.playList.children) {
        const id = row.dataset.id;
        row.classList.toggle('selected', state.selectedIds.has(id));
        row.classList.toggle('focused', state.focusId === id);
    }
}

function renderToolbar() {
    const hasItems = state.items.length > 0;
    const visibility = hasItems ? 'visible' : 'hidden';
    for (const tool of dom.tools.children) {
        if (!tool.classList.contains('alwaysshown')) {
            tool.style.visibility = visibility;
        }
    }
    dom.playBtn.disabled = !hasItems;
    if (!hasItems) {
        dom.saveBtn.disabled = true;
        dom.moveBtn.disabled = true;
        dom.removeBtn.disabled = true;
        return;
    }

    const hasSelection = state.items.some((item) => state.selectedIds.has(item.id));
    const hasSavable = state.items.some(
        (item) => state.selectedIds.has(item.id)
            && !item.saved
            && state.savingStatus.get(item.id) !== 'saving',
    );
    dom.moveBtn.disabled = !hasSelection;
    dom.removeBtn.disabled = !hasSelection;
    dom.saveBtn.disabled = !hasSavable;
}

function renderPlaylistSelector() {
    const fragment = document.createDocumentFragment();
    for (const name of state.playlists) {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        option.selected = name === state.playlistName;
        fragment.appendChild(option);
    }
    dom.playlistSelect.replaceChildren(fragment);
    dom.playlistSelect.style.display = state.playlists.length <= 1 ? 'none' : 'inline-block';

    const isDefault = state.playlistName === DEFAULT_PLAYLIST;
    dom.playlistDeleteBtn.disabled = isDefault;
    dom.playlistRenameBtn.disabled = isDefault;
}

function focusPlaylist() {
    if (state.mode === 'playlist' && state.modal === null) {
        dom.playList.focus({ preventScroll: true });
    }
}

function focusVideoPane() {
    if (state.mode === 'video' && state.modal === null && document.activeElement !== dom.videoPane) {
        dom.videoPane.focus({ preventScroll: true });
    }
}

function renderView() {
    const isVideo = state.mode === 'video';
    dom.playListPane.hidden = isVideo;
    dom.videoPane.hidden = !isVideo;
    if (isVideo) {
        setVideoPlaySize();
        focusVideoPane();
    } else {
        if (document.fullscreenElement) {
            document.exitFullscreen().catch(() => {});
        }
        focusPlaylist();
        setApplicationTitle('');
    }
}

function openModal(kind) {
    state.modal = kind;
    if (kind === 'help') {
        const isVideo = state.mode === 'video';
        dom.playlistShortcuts.style.display = isVideo ? 'none' : 'block';
        dom.videoShortcuts.style.display = isVideo ? 'block' : 'none';
        dom.helpModal.classList.add('is-visible');
        dom.helpCloseBtn.focus();
    } else if (kind === 'move') {
        dom.moveModal.classList.add('is-visible');
        dom.movePlaylistSelect.focus();
    }
}

function closeModal() {
    if (!state.modal) {
        return;
    }
    dom.helpModal.classList.remove('is-visible');
    dom.moveModal.classList.remove('is-visible');
    state.pendingMoveIds = [];
    state.modal = null;
    if (state.mode === 'video') {
        focusVideoPane();
    } else {
        focusPlaylist();
    }
}

function persistPlaylistOrder() {
    const itemIds = state.items.map((item) => item.id);
    return savePlaylistOrder(state.playlistName, itemIds, state.focusId)
        .catch((err) => console.error('Failed to save playlist:', err));
}

async function refreshPlaylists() {
    state.playlists = await listPlaylists();
    renderPlaylistSelector();
}

async function loadPlaylistView(name) {
    const seq = ++state.loadSeq;
    let loaded = await loadPlaylist(name);
    if (!loaded && name !== DEFAULT_PLAYLIST) {
        loaded = await loadPlaylist(DEFAULT_PLAYLIST);
    }
    if (seq !== state.loadSeq || !loaded) {
        return;
    }

    state.playlistName = loaded.name;
    state.items = loaded.items;
    state.focusId = loaded.focusId;
    state.selectedIds.clear();
    state.anchorId = null;
    state.lastRemovedIndex = -1;
    localStorage.setItem(LAST_PLAYLIST_KEY, loaded.name);

    await refreshPlaylists();
    if (seq !== state.loadSeq) {
        return;
    }
    renderPlaylist();
    renderToolbar();
}

async function verifyPermission(fileHandle) {
    const options = { mode: 'read' };
    if (await fileHandle.queryPermission(options) === 'granted') {
        return true;
    }
    return await fileHandle.requestPermission(options) === 'granted';
}

async function ensureFileAccess(item) {
    const cached = state.fileCache.get(item.id);
    if (cached) {
        return cached;
    }
    if (item.saved) {
        const blob = await getItemBlob(item.id);
        if (blob) {
            state.fileCache.set(item.id, blob);
        }
        return blob;
    }
    if (!item.handle) {
        return null;
    }
    if (!await verifyPermission(item.handle)) {
        console.log(`Permission denied for file handle: ${item.name}`);
        return null;
    }
    const file = await item.handle.getFile();
    state.fileCache.set(item.id, file);
    if (item.size === null) {
        item.size = file.size;
    }
    return file;
}

async function openFiles() {
    let handles;
    try {
        handles = await window.showOpenFilePicker(VIDEO_PICKER_OPTIONS);
    } catch (err) {
        if (err.name !== 'AbortError') {
            console.error('Failed to open files:', err);
        }
        return;
    }
    if (!handles || handles.length === 0) {
        return;
    }

    const targetPlaylist = state.playlistName;
    const newItems = await addHandleItems(targetPlaylist, handles);
    if (state.playlistName !== targetPlaylist) {
        return;
    }
    state.items.push(...newItems);
    if (!state.focusId && state.items.length > 0) {
        state.focusId = state.items[0].id;
    }
    renderPlaylist();
    renderToolbar();
    focusPlaylist();
}

async function saveSelectedFiles() {
    const targets = state.items
        .filter(
            (item) => state.selectedIds.has(item.id)
                && !item.saved
                && state.savingStatus.get(item.id) !== 'saving',
        )
        .map((item) => ({ ...item }));

    if (targets.length === 0) {
        return;
    }

    for (const target of targets) {
        state.savingStatus.set(target.id, 'saving');
    }
    renderPlaylist();
    renderToolbar();

    const ready = [];
    for (const target of targets) {
        try {
            const file = await ensureFileAccess(target);
            if (file) {
                ready.push({ id: target.id, file });
            } else {
                state.savingStatus.set(target.id, 'error');
            }
        } catch (err) {
            console.error(`Failed to read file "${target.name}":`, err);
            state.savingStatus.set(target.id, 'error');
        }
    }

    for (const { id, file } of ready) {
        try {
            const result = await saveItemBlob(id, file);
            if (!result || !result.file) {
                state.savingStatus.delete(id);
                continue;
            }
            state.fileCache.set(id, result.file);
            state.savingStatus.delete(id);
            const liveItem = state.items.find((item) => item.id === id);
            if (liveItem) {
                Object.assign(liveItem, result.item);
            }
        } catch (err) {
            console.error('Failed to store video in IndexedDB:', err);
            state.savingStatus.set(id, 'error');
        }
    }

    renderPlaylist();
    renderToolbar();
    if (!document.activeElement || document.activeElement === document.body || document.activeElement === dom.saveBtn) {
        focusPlaylist();
    }
}

async function removeSelectedItems() {
    const removeIds = [];
    let firstRemovedIndex = -1;
    state.items.forEach((item, index) => {
        if (state.selectedIds.has(item.id)) {
            removeIds.push(item.id);
            if (firstRemovedIndex === -1) {
                firstRemovedIndex = index;
            }
        }
    });
    if (removeIds.length === 0) {
        return;
    }

    const targetPlaylist = state.playlistName;
    await removeItems(targetPlaylist, removeIds);
    const removeSet = new Set(removeIds);
    for (const id of removeSet) {
        state.fileCache.delete(id);
        state.savingStatus.delete(id);
    }
    if (state.playingId && removeSet.has(state.playingId)) {
        clearVideoSource();
    }
    if (state.playlistName !== targetPlaylist) {
        return;
    }

    state.items = state.items.filter((item) => !removeSet.has(item.id));
    for (const id of removeSet) {
        state.selectedIds.delete(id);
    }
    if (state.focusId && removeSet.has(state.focusId)) {
        state.focusId = null;
        state.lastRemovedIndex = firstRemovedIndex;
    }
    if (state.anchorId && removeSet.has(state.anchorId)) {
        state.anchorId = null;
    }
    renderPlaylist();
    renderToolbar();
    if (!document.activeElement || document.activeElement === document.body || document.activeElement === dom.removeBtn) {
        focusPlaylist();
    }
}

async function openMoveModal() {
    const moveIds = state.items
        .filter((item) => state.selectedIds.has(item.id))
        .map((item) => item.id);
    if (moveIds.length === 0) {
        return;
    }

    const playlists = await listPlaylists();
    const others = playlists.filter((name) => name !== state.playlistName);
    if (others.length === 0) {
        alert('Create another playlist first to move videos.');
        return;
    }

    state.pendingMoveIds = moveIds;
    const fragment = document.createDocumentFragment();
    for (const name of others) {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        fragment.appendChild(option);
    }
    dom.movePlaylistSelect.replaceChildren(fragment);
    openModal('move');
}

async function executeMove() {
    const targetName = dom.movePlaylistSelect.value;
    const moveIds = state.pendingMoveIds.slice();
    const fromName = state.playlistName;
    closeModal();
    if (!targetName || moveIds.length === 0) {
        return;
    }

    await moveItems(fromName, targetName, moveIds);
    if (state.playlistName !== fromName) {
        return;
    }

    const moveSet = new Set(moveIds);
    state.items = state.items.filter((item) => !moveSet.has(item.id));
    for (const id of moveSet) {
        state.selectedIds.delete(id);
    }
    if (state.focusId && moveSet.has(state.focusId)) {
        state.focusId = null;
    }
    if (state.anchorId && moveSet.has(state.anchorId)) {
        state.anchorId = null;
    }
    renderPlaylist();
    renderToolbar();
}

async function onPlaylistChange() {
    const nextName = dom.playlistSelect.value;
    const fromPointer = state.selectPointerActive;
    state.selectPointerActive = false;
    if (nextName === state.playlistName) {
        if (fromPointer) {
            focusPlaylist();
        }
        return;
    }
    saveCurrentPlaybackInfo();
    await persistPlaylistOrder();
    await loadPlaylistView(nextName);
    if (fromPointer) {
        focusPlaylist();
    }
}

async function handleNewPlaylist() {
    const raw = prompt('Enter name for the new playlist:');
    const name = raw?.trim();
    if (!name) {
        focusPlaylist();
        return;
    }
    const existing = await listPlaylists();
    if (existing.includes(name)) {
        alert('A playlist with this name already exists.');
        focusPlaylist();
        return;
    }

    saveCurrentPlaybackInfo();
    await persistPlaylistOrder();
    await createPlaylist(name);
    await loadPlaylistView(name);
    focusPlaylist();
}

async function handleRenamePlaylist() {
    if (state.playlistName === DEFAULT_PLAYLIST) {
        return;
    }
    const raw = prompt('Enter new name for the playlist:', state.playlistName);
    const newName = raw?.trim();
    if (!newName || newName === state.playlistName) {
        focusPlaylist();
        return;
    }
    const existing = await listPlaylists();
    if (existing.includes(newName)) {
        alert('A playlist with this name already exists.');
        focusPlaylist();
        return;
    }

    await renamePlaylist(state.playlistName, newName);
    state.playlistName = newName;
    localStorage.setItem(LAST_PLAYLIST_KEY, newName);
    await refreshPlaylists();
    focusPlaylist();
}

async function handleDeletePlaylist() {
    if (state.playlistName === DEFAULT_PLAYLIST) {
        return;
    }
    if (!confirm(`Are you sure you want to delete the playlist "${state.playlistName}"?`)) {
        focusPlaylist();
        return;
    }
    const removedIds = state.items.map((item) => item.id);
    await deletePlaylist(state.playlistName);
    for (const id of removedIds) {
        state.fileCache.delete(id);
        state.savingStatus.delete(id);
    }
    await loadPlaylistView(DEFAULT_PLAYLIST);
    focusPlaylist();
}

function selectRange(fromId, toId) {
    const start = getItemIndex(fromId);
    const end = getItemIndex(toId);
    if (start === -1 || end === -1) {
        return;
    }
    const [lo, hi] = start <= end ? [start, end] : [end, start];
    state.selectedIds.clear();
    for (let i = lo; i <= hi; i++) {
        state.selectedIds.add(state.items[i].id);
    }
}

function handlePlaylistClick(itemId, event) {
    const hadFocus = state.focusId !== null;
    state.focusId = itemId;
    state.lastRemovedIndex = -1;

    if (!hadFocus) {
        state.anchorId = itemId;
    } else if (event.shiftKey && state.anchorId) {
        selectRange(state.anchorId, itemId);
    } else if (event.ctrlKey) {
        if (state.selectedIds.has(itemId)) {
            state.selectedIds.delete(itemId);
        } else {
            state.selectedIds.add(itemId);
        }
        state.anchorId = itemId;
    } else {
        const wasOnlySelected = state.selectedIds.size === 1 && state.selectedIds.has(itemId);
        state.selectedIds.clear();
        if (!wasOnlySelected) {
            state.selectedIds.add(itemId);
        }
        state.anchorId = itemId;
    }

    syncRowClasses();
    renderToolbar();
    persistPlaylistOrder();
}

function reorderSelectionByKey(direction) {
    const selectedIndices = [];
    state.items.forEach((item, index) => {
        if (state.selectedIds.has(item.id)) {
            selectedIndices.push(index);
        }
    });
    if (selectedIndices.length === 0) {
        return;
    }

    const first = selectedIndices[0];
    const last = selectedIndices[selectedIndices.length - 1];
    const isContiguous = selectedIndices.length === last - first + 1;

    if (!isContiguous) {
        const span = state.items.slice(first, last + 1);
        const selected = span.filter((item) => state.selectedIds.has(item.id));
        const unselected = span.filter((item) => !state.selectedIds.has(item.id));
        const reordered = direction === 'up'
            ? [...selected, ...unselected]
            : [...unselected, ...selected];
        state.items.splice(first, span.length, ...reordered);
    } else if (direction === 'up' && first > 0) {
        const [displaced] = state.items.splice(first - 1, 1);
        state.items.splice(last, 0, displaced);
    } else if (direction === 'down' && last < state.items.length - 1) {
        const [displaced] = state.items.splice(last + 1, 1);
        state.items.splice(first, 0, displaced);
    } else {
        return;
    }

    renderPlaylist();
    persistPlaylistOrder();
}

function stopAutoScroll() {
    if (state.scrollFrame !== null) {
        cancelAnimationFrame(state.scrollFrame);
        state.scrollFrame = null;
    }
}

function startAutoScroll(delta) {
    if (state.scrollFrame !== null) {
        return;
    }
    const step = () => {
        dom.playListPane.scrollTop += delta;
        state.scrollFrame = requestAnimationFrame(step);
    };
    state.scrollFrame = requestAnimationFrame(step);
}

function wirePlaylistDragAndDrop() {
    dom.playList.addEventListener('dragstart', (event) => {
        const row = event.target.closest('.playlist-item');
        if (!row) {
            return;
        }
        const id = row.dataset.id;
        if (!state.selectedIds.has(id)) {
            state.selectedIds.clear();
            state.selectedIds.add(id);
            syncRowClasses();
            renderToolbar();
        }
        for (const child of dom.playList.children) {
            if (state.selectedIds.has(child.dataset.id)) {
                child.classList.add('dragging');
            }
        }
        event.dataTransfer.setData('text/plain', JSON.stringify(Array.from(state.selectedIds)));
    });

    dom.playList.addEventListener('dragend', () => {
        stopAutoScroll();
        for (const child of dom.playList.children) {
            child.classList.remove('dragging', 'dragover');
        }
    });

    dom.playList.addEventListener('dragover', (event) => {
        const row = event.target.closest('.playlist-item');
        if (!row) {
            return;
        }
        event.preventDefault();
        row.classList.add('dragover');
    });

    dom.playList.addEventListener('dragleave', (event) => {
        const row = event.target.closest('.playlist-item');
        if (row && !row.contains(event.relatedTarget)) {
            row.classList.remove('dragover');
        }
    });

    dom.playList.addEventListener('drop', (event) => {
        const row = event.target.closest('.playlist-item');
        if (!row) {
            return;
        }
        event.preventDefault();
        row.classList.remove('dragover');
        stopAutoScroll();

        const targetId = row.dataset.id;
        if (state.selectedIds.size === 0 || state.selectedIds.has(targetId)) {
            return;
        }

        const moving = state.items.filter((item) => state.selectedIds.has(item.id));
        const remaining = state.items.filter((item) => !state.selectedIds.has(item.id));
        const targetIndex = remaining.findIndex((item) => item.id === targetId);
        if (targetIndex === -1) {
            return;
        }

        const rect = row.getBoundingClientRect();
        const insertIndex = event.clientY < rect.top + rect.height / 2
            ? targetIndex
            : targetIndex + 1;
        remaining.splice(insertIndex, 0, ...moving);
        state.items = remaining;
        renderPlaylist();
        persistPlaylistOrder();
    });

    dom.playListPane.addEventListener('dragover', (event) => {
        event.preventDefault();
        const rect = dom.playListPane.getBoundingClientRect();
        if (event.clientY < rect.top + SCROLL_THRESHOLD_PX) {
            startAutoScroll(-SCROLL_SPEED_PX);
        } else if (event.clientY > rect.bottom - SCROLL_THRESHOLD_PX) {
            startAutoScroll(SCROLL_SPEED_PX);
        } else {
            stopAutoScroll();
        }
    });

    dom.playListPane.addEventListener('dragleave', stopAutoScroll);
    dom.playListPane.addEventListener('drop', stopAutoScroll);
}

function resetHideControlsTimer() {
    dom.video.classList.remove('hide-controls');
    clearTimeout(state.hideControlsTimeout);
    const delay = dom.video.paused ? 5000 : 2000;
    state.hideControlsTimeout = setTimeout(() => {
        dom.video.classList.add('hide-controls');
    }, delay);
}

function setOverlayVisibility(visible) {
    const value = visible ? 'visible' : 'hidden';
    for (const label of dom.labels) {
        label.style.visibility = value;
    }
}

function showOverlay() {
    clearTimeout(state.overlayTimeout);
    state.overlayTimeout = null;
    setOverlayVisibility(true);
}

function hideOverlay() {
    clearTimeout(state.overlayTimeout);
    state.overlayTimeout = null;
    setOverlayVisibility(false);
}

function flashOverlay(durationMs = OVERLAY_TIMEOUT_MS) {
    clearTimeout(state.overlayTimeout);
    setOverlayVisibility(true);
    state.overlayTimeout = setTimeout(hideOverlay, durationMs);
}

function setNotification(label, text) {
    label.textContent = text;
    flashOverlay();
}

function setVideoPlaySize() {
    dom.video.width = window.innerWidth;
    dom.video.height = window.innerHeight;
    setAspectSizeInfo();
}

function setAspectSizeInfo() {
    const vw = dom.video.videoWidth;
    const vh = dom.video.videoHeight;
    const ratio = ratioString(vw, vh);

    if (dom.video.style.objectFit === 'contain') {
        let w = dom.video.width;
        let h = dom.video.height;
        if (vw && vh) {
            if (w * vh < vw * h) {
                h = Math.round((w * vh) / vw);
            } else {
                w = Math.round((h * vw) / vh);
            }
        }
        dom.aspectLabel.textContent = `contain (aspect) ${w} × ${h}`;
    } else if (dom.video.style.objectFit === 'none') {
        dom.aspectLabel.textContent = 'none (1-to-1)';
    } else {
        dom.aspectLabel.textContent = `fill (stretch) ${dom.video.width} × ${dom.video.height}`;
    }

    dom.sizeLabel.textContent = `${vw} × ${vh} (${ratio})`;
}

function showInfo() {
    const playing = getPlayingItem();
    dom.speedLabel.textContent = `Speed: ${dom.video.playbackRate.toFixed(2)}`;
    dom.loopLabel.textContent = state.loop ? 'Loop' : 'No Loop';
    dom.titleLabel.textContent = playing ? prettyFilename(playing.name) : '';
    dom.abLabel.textContent = playing && playing.marks.length > 0
        ? `Marks: ${playing.marks.map(toHHMMSS).join(', ')}`
        : '';
    flashOverlay();
}

function toggleInfo() {
    const visible = dom.labels.some((label) => label.style.visibility === 'visible');
    if (visible) {
        hideOverlay();
    } else {
        showInfo();
        showOverlay();
    }
}

function clearVideoSource() {
    state.playSeq++;
    state.playingId = null;
    state.lastTime = -1;
    state.willEndAtTime = null;
    dom.video.pause();
    dom.video.removeAttribute('src');
    dom.video.load();
    if (state.objectUrl) {
        URL.revokeObjectURL(state.objectUrl);
        state.objectUrl = null;
    }
}

function setVideoSource(file) {
    const nextUrl = URL.createObjectURL(file);
    const prevUrl = state.objectUrl;
    state.objectUrl = nextUrl;
    dom.video.src = nextUrl;
    if (prevUrl) {
        URL.revokeObjectURL(prevUrl);
    }
}

function saveCurrentPlaybackInfo(positionOverride) {
    const item = getPlayingItem();
    if (!item) {
        return;
    }
    const now = Date.now();
    const position = positionOverride !== undefined ? positionOverride : dom.video.currentTime;
    item.lastPlayedTime = now;
    item.lastPlaybackPosition = position;
    updateItem(item.id, { lastPlayedTime: now, lastPlaybackPosition: position })
        .catch((err) => console.error('Failed to save playback info:', err));

    const label = dom.playList.querySelector(
        `.playlist-item[data-id="${CSS.escape(item.id)}"] .last-played`,
    );
    if (label) {
        label.textContent = formatLastPlayed(now);
    }
}

function findNextIndex(offset) {
    const len = state.items.length;
    if (len === 0) {
        return -1;
    }
    const current = getItemIndex(state.playingId);
    if (current === -1) {
        return -1;
    }
    const raw = current + offset;
    if (!state.loop && (raw < 0 || raw >= len)) {
        return -1;
    }
    return (raw + len) % len;
}

async function playAt(index, resume, saveOutgoing = true) {
    if (state.items.length === 0 || index < 0 || index >= state.items.length) {
        exitVideoMode(saveOutgoing);
        return false;
    }

    const seq = ++state.playSeq;
    const item = state.items[index];
    const file = await ensureFileAccess(item);
    if (seq !== state.playSeq || !file) {
        return false;
    }

    if (saveOutgoing && state.playingId && state.playingId !== item.id) {
        saveCurrentPlaybackInfo();
    }

    const switching = state.playingId !== item.id;
    if (switching) {
        const lastSpeed = dom.video.playbackRate;
        state.playingId = item.id;
        state.lastTime = -1;
        state.willEndAtTime = null;
        item.marks = [...item.marks].sort((a, b) => a - b);
        setVideoSource(file);
        dom.video.playbackRate = lastSpeed;
        if (resume && item.lastPlaybackPosition > 0) {
            dom.video.currentTime = item.lastPlaybackPosition;
        }
    }

    saveCurrentPlaybackInfo();
    setApplicationTitle(prettyFilename(item.name));
    state.mode = 'video';
    renderView();
    dom.video.play().catch((err) => console.error('Playback failed:', err));
    showInfo();
    return true;
}

async function playNext(offset, saveOutgoing = true) {
    const nextIndex = findNextIndex(offset);
    if (nextIndex < 0) {
        return false;
    }
    return playAt(nextIndex, false, saveOutgoing);
}

async function playFromFocus() {
    if (state.items.length === 0) {
        return;
    }
    const index = state.focusId ? getItemIndex(state.focusId) : 0;
    await playAt(index >= 0 ? index : 0, true);
}

function exitVideoMode(savePosition = true) {
    if (savePosition) {
        saveCurrentPlaybackInfo();
    }
    if (state.playingId) {
        state.focusId = state.playingId;
    }
    clearVideoSource();
    hideOverlay();
    state.mode = 'playlist';
    renderPlaylist();
    renderToolbar();
    renderView();
    if (state.focusId) {
        const idx = getItemIndex(state.focusId);
        if (idx >= 0) {
            dom.playList.children[idx]?.scrollIntoView({ block: 'nearest' });
        }
    }
    persistPlaylistOrder();
}

function handleChapterTrack(track) {
    if (handledTracks.has(track)) {
        return;
    }
    handledTracks.add(track);
    track.mode = 'hidden';

    const extract = () => {
        if (!track.cues || !Array.from(dom.video.textTracks).includes(track)) {
            return;
        }
        const playing = getPlayingItem();
        if (!playing) {
            return;
        }
        let changed = false;
        for (const cue of track.cues) {
            if (!playing.marks.some((mark) => Math.abs(mark - cue.startTime) < 0.1)) {
                playing.marks.push(cue.startTime);
                changed = true;
            }
        }
        if (changed) {
            playing.marks.sort((a, b) => a - b);
            updateItem(playing.id, { marks: playing.marks })
                .catch((err) => console.error('Failed to save chapter marks:', err));
        }
    };

    track.addEventListener('cuechange', extract);
    extract();
}

function handleTimeUpdate() {
    if (dom.video.readyState < 4) {
        dom.timeLabel.textContent = '';
        return;
    }

    const time = dom.video.currentTime;
    const duration = dom.video.duration;
    const playing = getPlayingItem();
    const marks = playing ? playing.marks : [];

    if (state.loop && state.lastTime !== -1 && time > state.lastTime) {
        for (let i = 0; i < marks.length; i++) {
            const mark = marks[i];
            if (mark > state.lastTime && mark <= time + 0.1) {
                const prev = i > 0 ? marks[i - 1] : 0;
                dom.video.currentTime = prev;
                state.lastTime = prev;
                setNotification(dom.abLabel, `Looping: ${toHHMMSS(prev)} - ${toHHMMSS(mark)}`);
                return;
            }
        }
        if (Number.isFinite(duration) && time >= duration - 0.1 && state.lastTime < duration) {
            const prev = marks.length > 0 ? marks[marks.length - 1] : 0;
            dom.video.currentTime = prev;
            state.lastTime = prev;
            setNotification(dom.abLabel, `Looping: ${toHHMMSS(prev)} - End`);
            return;
        }
    }
    state.lastTime = time;

    const remainingSeconds = (duration - time) / dom.video.playbackRate;
    if (state.willEndAtTime === null) {
        const now = new Date();
        const secondsOfDay = (now.getHours() * 60 + now.getMinutes()) * 60 + now.getSeconds();
        state.willEndAtTime = toHHMMSS((secondsOfDay + remainingSeconds) % 86400);
    }
    dom.timeLabel.textContent =
        `${toHHMMSS(time)} / ${toHHMMSS(duration)} (${toHHMMSS(remainingSeconds)} / ${state.willEndAtTime})`;
}

function adjustPlaybackRate(nextRate) {
    const clamped = Math.min(2.0, Math.max(0.1, Math.round(nextRate * 10) / 10));
    dom.video.playbackRate = clamped;
    state.willEndAtTime = null;
    setNotification(dom.speedLabel, `Speed: ${clamped.toFixed(2)}`);
}

function adjustVolume(delta) {
    dom.video.volume = Math.min(1, Math.max(0, Math.round((dom.video.volume + delta) * 100) / 100));
}

function seekBy(delta) {
    const maxTime = Number.isFinite(dom.video.duration) ? dom.video.duration : Infinity;
    dom.video.currentTime = Math.min(maxTime, Math.max(0, dom.video.currentTime + delta));
    resetHideControlsTimer();
    flashOverlay();
}

function toggleAspect() {
    const next = { contain: 'fill', fill: 'none', none: 'contain' };
    dom.video.style.objectFit = next[dom.video.style.objectFit] || 'contain';
    setAspectSizeInfo();
    flashOverlay();
}

function toggleFullscreen() {
    if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
    } else {
        dom.videoPane.requestFullscreen().then(setVideoPlaySize).catch(() => {});
    }
}

function addMark() {
    const playing = getPlayingItem();
    if (!playing) {
        return;
    }
    const now = dom.video.currentTime;
    if (playing.marks.some((mark) => Math.abs(mark - now) < 0.1)) {
        return;
    }
    playing.marks.push(now);
    playing.marks.sort((a, b) => a - b);
    updateItem(playing.id, { marks: playing.marks })
        .catch((err) => console.error('Failed to save mark:', err));
    setNotification(dom.abLabel, `Mark Set: ${toHHMMSS(now)}`);
}

function deleteMark() {
    const playing = getPlayingItem();
    if (!playing) {
        return;
    }
    const now = dom.video.currentTime;
    let closestIndex = -1;
    let minDiff = Infinity;
    playing.marks.forEach((mark, index) => {
        const diff = Math.abs(mark - now);
        if (diff < minDiff && diff < 2) {
            minDiff = diff;
            closestIndex = index;
        }
    });
    if (closestIndex === -1) {
        return;
    }
    playing.marks.splice(closestIndex, 1);
    updateItem(playing.id, { marks: playing.marks })
        .catch((err) => console.error('Failed to delete mark:', err));
    setNotification(dom.abLabel, 'Mark Deleted');
}

function jumpToNextMark() {
    const playing = getPlayingItem();
    if (!playing) {
        return;
    }
    const next = playing.marks.find((mark) => mark > dom.video.currentTime + 0.1);
    if (next !== undefined) {
        dom.video.currentTime = next;
        setNotification(dom.abLabel, `Jump to: ${toHHMMSS(next)}`);
    }
}

function jumpToPrevMark() {
    const playing = getPlayingItem();
    if (!playing) {
        return;
    }
    const now = dom.video.currentTime;
    let target = 0;
    for (let i = playing.marks.length - 1; i >= 0; i--) {
        if (playing.marks[i] < now - 2) {
            target = playing.marks[i];
            break;
        }
        if (playing.marks[i] < now - 0.1) {
            target = i > 0 ? playing.marks[i - 1] : 0;
            break;
        }
    }
    dom.video.currentTime = target;
    setNotification(dom.abLabel, `Jump to: ${toHHMMSS(target)}`);
}

function handleVideoKey(event) {
    if (event.ctrlKey) {
        return false;
    }
    switch (event.key) {
        case ' ':
            if (dom.video.paused) {
                dom.video.play().catch((err) => console.error('Playback failed:', err));
            } else {
                dom.video.pause();
            }
            return true;
        case 'm':
            dom.video.muted = !dom.video.muted;
            return true;
        case 'ArrowUp':
            adjustVolume(0.05);
            return true;
        case 'ArrowDown':
            adjustVolume(-0.05);
            return true;
        case '[':
            adjustPlaybackRate(dom.video.playbackRate - 0.1);
            return true;
        case '=':
            adjustPlaybackRate(1.0);
            return true;
        case ']':
            adjustPlaybackRate(dom.video.playbackRate + 0.1);
            return true;
        case 'ArrowRight':
            seekBy(event.shiftKey ? 5 : 30);
            return true;
        case 'ArrowLeft':
            seekBy(event.shiftKey ? -1 : -10);
            return true;
        case 'a':
            toggleAspect();
            return true;
        case 'f':
            toggleFullscreen();
            return true;
        case 'l':
            state.loop = !state.loop;
            setNotification(dom.loopLabel, state.loop ? 'Loop' : 'No Loop');
            return true;
        case 'r':
            addMark();
            return true;
        case 'R':
            deleteMark();
            return true;
        case 'n':
            playNext(1);
            return true;
        case 'N':
            jumpToNextMark();
            return true;
        case 'o':
            openFiles();
            return true;
        case 'p':
            playNext(-1);
            return true;
        case 'P':
            jumpToPrevMark();
            return true;
        case '.':
            if (dom.video.paused) {
                toggleInfo();
            } else {
                showInfo();
            }
            return true;
        case 'q':
            exitVideoMode();
            return true;
        default:
            return false;
    }
}

function moveFocus(direction, extendSelection) {
    const len = state.items.length;
    if (len === 0) {
        return;
    }
    const currentIndex = state.focusId ? getItemIndex(state.focusId) : -1;
    let nextIndex;
    if (currentIndex === -1) {
        if (state.lastRemovedIndex !== -1) {
            nextIndex = direction === 'down'
                ? Math.min(state.lastRemovedIndex, len - 1)
                : Math.max(0, state.lastRemovedIndex - 1);
            state.lastRemovedIndex = -1;
        } else {
            nextIndex = 0;
        }
    } else if (direction === 'down') {
        nextIndex = Math.min(len - 1, currentIndex + 1);
    } else {
        nextIndex = Math.max(0, currentIndex - 1);
    }

    const nextId = state.items[nextIndex].id;
    if (extendSelection) {
        if (!state.anchorId) {
            state.anchorId = state.focusId ?? state.items[0].id;
        }
        selectRange(state.anchorId, nextId);
        renderToolbar();
    } else {
        state.anchorId = null;
    }

    const changed = nextId !== state.focusId;
    state.focusId = nextId;
    if (changed) {
        state.lastRemovedIndex = -1;
    }
    syncRowClasses();
    if (changed) {
        const row = dom.playList.children[nextIndex];
        row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        persistPlaylistOrder();
    }
}

function handlePlaylistKey(event) {
    if (event.ctrlKey) {
        if (event.key === 'a') {
            state.selectedIds = new Set(state.items.map((item) => item.id));
            state.anchorId = state.items.at(-1)?.id ?? null;
            syncRowClasses();
            renderToolbar();
            return true;
        }
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            reorderSelectionByKey(event.key === 'ArrowUp' ? 'up' : 'down');
            return true;
        }
        return false;
    }

    switch (event.key) {
        case 'Escape':
            state.selectedIds.clear();
            state.anchorId = null;
            syncRowClasses();
            renderToolbar();
            return true;
        case 'o':
            openFiles();
            return true;
        case 's':
            saveSelectedFiles();
            return true;
        case 'm':
            openMoveModal();
            return true;
        case 'x':
            removeSelectedItems();
            return true;
        case 'v':
            playFromFocus();
            return true;
        case 'ArrowUp':
        case 'ArrowDown':
            if (state.items.length === 0) {
                return false;
            }
            moveFocus(event.key === 'ArrowUp' ? 'up' : 'down', event.shiftKey);
            return true;
        case ' ':
            if (state.items.length === 0) {
                return false;
            }
            if (state.focusId) {
                if (state.selectedIds.has(state.focusId)) {
                    state.selectedIds.delete(state.focusId);
                } else {
                    state.selectedIds.add(state.focusId);
                }
                state.anchorId = state.focusId;
                state.lastRemovedIndex = -1;
                syncRowClasses();
                renderToolbar();
            }
            return true;
        default:
            return false;
    }
}

function trapModalTab(event) {
    const modalEl = state.modal === 'move' ? dom.moveModal : dom.helpModal;
    const focusables = Array.from(
        modalEl.querySelectorAll('button:not(:disabled), select:not(:disabled), [tabindex="0"]'),
    );
    if (focusables.length === 0) {
        event.preventDefault();
        return;
    }
    const currentIndex = focusables.indexOf(document.activeElement);
    const nextIndex = event.shiftKey
        ? (currentIndex <= 0 ? focusables.length - 1 : currentIndex - 1)
        : (currentIndex === -1 || currentIndex >= focusables.length - 1 ? 0 : currentIndex + 1);
    event.preventDefault();
    focusables[nextIndex].focus();
}

function handleGlobalKeyDown(event) {
    if (event.isComposing || event.altKey || event.metaKey) {
        return;
    }

    if (state.modal !== null) {
        if (event.key === 'Tab' && !event.ctrlKey) {
            trapModalTab(event);
            return;
        }
        if (!event.ctrlKey && (event.key === 'Escape' || (event.key === '?' && state.modal === 'help'))) {
            event.preventDefault();
            closeModal();
        }
        return;
    }

    const target = event.target instanceof HTMLElement ? event.target : null;
    if (state.mode === 'playlist' && target?.closest('select, input, textarea, button')) {
        if (!event.ctrlKey && event.key === 'Escape') {
            event.preventDefault();
            focusPlaylist();
        }
        return;
    }

    if (!event.ctrlKey && event.key === '?') {
        event.preventDefault();
        openModal('help');
        return;
    }

    if (state.mode === 'video' && !event.ctrlKey && event.key === 'Escape' && document.activeElement === dom.video) {
        setTimeout(focusVideoPane, 0);
        return;
    }

    const handled = state.mode === 'video'
        ? handleVideoKey(event)
        : handlePlaylistKey(event);
    if (handled) {
        event.preventDefault();
        event.stopPropagation();
        if (state.mode === 'video' && document.activeElement === dom.video) {
            focusVideoPane();
        }
    }
}

function wireEvents() {
    window.addEventListener('keydown', handleGlobalKeyDown, true);
    window.addEventListener('resize', () => {
        if (state.mode === 'video') {
            setVideoPlaySize();
        }
    });

    const flushPlayback = () => {
        saveCurrentPlaybackInfo();
    };
    window.addEventListener('pagehide', flushPlayback);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            flushPlayback();
        }
    });

    dom.openBtn.addEventListener('click', openFiles);
    dom.playBtn.addEventListener('click', playFromFocus);
    dom.saveBtn.addEventListener('click', saveSelectedFiles);
    dom.moveBtn.addEventListener('click', openMoveModal);
    dom.removeBtn.addEventListener('click', removeSelectedItems);
    dom.playlistSelect.addEventListener('pointerdown', () => {
        state.selectPointerActive = true;
    });
    dom.playlistSelect.addEventListener('keydown', () => {
        state.selectPointerActive = false;
    });
    dom.playlistSelect.addEventListener('blur', () => {
        state.selectPointerActive = false;
    });
    dom.playlistSelect.addEventListener('change', onPlaylistChange);
    dom.playlistNewBtn.addEventListener('click', handleNewPlaylist);
    dom.playlistRenameBtn.addEventListener('click', handleRenamePlaylist);
    dom.playlistDeleteBtn.addEventListener('click', handleDeletePlaylist);

    dom.playList.addEventListener('click', (event) => {
        const row = event.target.closest('.playlist-item');
        if (row) {
            handlePlaylistClick(row.dataset.id, event);
        }
    });
    wirePlaylistDragAndDrop();

    dom.helpCloseBtn.addEventListener('click', closeModal);
    dom.helpModal.addEventListener('click', (event) => {
        if (event.target === dom.helpModal) {
            closeModal();
        }
    });
    dom.moveModalCloseBtn.addEventListener('click', closeModal);
    dom.moveCancelBtn.addEventListener('click', closeModal);
    dom.moveConfirmBtn.addEventListener('click', executeMove);
    dom.moveModal.addEventListener('click', (event) => {
        if (event.target === dom.moveModal) {
            closeModal();
        }
    });

    const noteVideoControlActivity = () => {
        if (state.videoPointerDown) {
            state.videoControlUsed = true;
        } else if (document.activeElement === dom.video) {
            focusVideoPane();
        }
    };
    const releaseVideoPointer = () => {
        if (!state.videoPointerDown) {
            return;
        }
        const shouldRefocus = state.videoControlUsed;
        state.videoPointerDown = false;
        state.videoControlUsed = false;
        if (shouldRefocus) {
            setTimeout(focusVideoPane, 0);
        }
    };

    dom.video.style.objectFit = 'contain';
    dom.video.addEventListener('pointerdown', () => {
        state.videoPointerDown = true;
        state.videoControlUsed = false;
    });
    window.addEventListener('pointerup', releaseVideoPointer);
    window.addEventListener('pointercancel', releaseVideoPointer);
    window.addEventListener('blur', () => {
        state.videoPointerDown = false;
        state.videoControlUsed = false;
    });
    dom.video.addEventListener('ended', async () => {
        saveCurrentPlaybackInfo(0);
        if (!await playNext(1, false)) {
            exitVideoMode(false);
        }
    });
    dom.video.addEventListener('pause', () => {
        state.willEndAtTime = null;
        saveCurrentPlaybackInfo();
        resetHideControlsTimer();
        noteVideoControlActivity();
    });
    dom.video.addEventListener('play', () => {
        state.willEndAtTime = null;
        resetHideControlsTimer();
        noteVideoControlActivity();
    });
    dom.video.addEventListener('seeking', () => {
        state.lastTime = -1;
        noteVideoControlActivity();
    });
    dom.video.addEventListener('seeked', () => {
        state.willEndAtTime = null;
        noteVideoControlActivity();
    });
    dom.video.addEventListener('volumechange', noteVideoControlActivity);
    dom.video.addEventListener('ratechange', () => {
        state.willEndAtTime = null;
    });
    dom.video.addEventListener('mousemove', resetHideControlsTimer);
    dom.video.addEventListener('timeupdate', handleTimeUpdate);
    dom.video.addEventListener('loadedmetadata', () => {
        setAspectSizeInfo();
        for (const track of dom.video.textTracks || []) {
            if (track.kind === 'chapters') {
                handleChapterTrack(track);
            }
        }
    });
    dom.video.textTracks?.addEventListener('addtrack', (event) => {
        if (event.track.kind === 'chapters') {
            handleChapterTrack(event.track);
        }
    });

    document.addEventListener('fullscreenchange', () => {
        if (document.fullscreenElement === dom.video) {
            document.exitFullscreen()
                .then(() => dom.videoPane.requestFullscreen())
                .catch(() => {})
                .finally(focusVideoPane);
        } else {
            focusVideoPane();
        }
        setVideoPlaySize();
    });
}

async function initialize() {
    cacheDom();
    wireEvents();
    renderView();

    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('sw.js').catch((err) => {
            console.log('Service Worker registration failed:', err);
        });
    }

    try {
        await openDb();
        const savedName = localStorage.getItem(LAST_PLAYLIST_KEY) || DEFAULT_PLAYLIST;
        await loadPlaylistView(savedName);
    } catch (err) {
        console.error('Failed to initialize database or load playlist:', err);
        renderToolbar();
    }
}

window.addEventListener('DOMContentLoaded', initialize);
