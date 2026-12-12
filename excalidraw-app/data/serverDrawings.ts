import { CaptureUpdateAction, exportScene } from "@excalidraw/excalidraw";
import { loadFromBlob } from "@excalidraw/excalidraw/data/blob";
import { serializeAsJSON } from "@excalidraw/excalidraw/data/json";
import { hashElementsVersion } from "@excalidraw/element";

import type {
  ExcalidrawElement,
  NonDeletedExcalidrawElement,
  OrderedExcalidrawElement,
} from "@excalidraw/element/types";
import type {
  AppState,
  BinaryFiles,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";

import { isCollaborationLink } from ".";

// Drawings saved on our own server (see server/server.mjs).
export type ServerDrawing = {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  thumbnail: string | null;
};

export type SaveStatus =
  | { state: "idle" }
  | { state: "saving" }
  | { state: "saved"; at: number }
  | { state: "error"; message: string };

type Current = { id: string; name: string } | null;

const PASSWORD_KEY = "excalidraw-server-password";
const CURRENT_KEY = "excalidraw-server-current";
const SAVE_DELAY = 2000;
const THUMB_SIZE = 320;
export const UNTITLED = "Sans titre";

export class UnauthorizedError extends Error {}

// --- store (read by the sidebar through useSyncExternalStore) ----------------

let current: Current = (() => {
  try {
    return JSON.parse(localStorage.getItem(CURRENT_KEY) || "null");
  } catch {
    return null;
  }
})();
let status: SaveStatus = { state: "idle" };

// A room link loads someone else's scene: it must never be auto-saved over
// the drawing that was open here. Detach before the room scene arrives.
const detachForRoomLink = () => {
  if (current && isCollaborationLink(window.location.href)) {
    current = null;
    localStorage.removeItem(CURRENT_KEY);
  }
};
detachForRoomLink();
window.addEventListener("hashchange", () => {
  detachForRoomLink();
  notify();
});
let drawings: ServerDrawing[] | null = null;
let loggedIn = !!localStorage.getItem(PASSWORD_KEY);

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

export const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const getCurrent = () => current;
export const getStatus = () => status;
export const getDrawings = () => drawings;
export const isLoggedIn = () => loggedIn;

const setStatus = (next: SaveStatus) => {
  status = next;
  notify();
};

const setCurrent = (next: Current) => {
  current = next;
  if (next) {
    localStorage.setItem(CURRENT_KEY, JSON.stringify(next));
  } else {
    localStorage.removeItem(CURRENT_KEY);
    status = { state: "idle" };
  }
  notify();
};

const upsertDrawing = (drawing: ServerDrawing) => {
  drawings = [drawing, ...(drawings || []).filter((d) => d.id !== drawing.id)];
  notify();
};

// --- API ---------------------------------------------------------------------

const request = async (path: string, init: RequestInit = {}) => {
  const res = await fetch(path, {
    ...init,
    headers: {
      authorization: `Bearer ${localStorage.getItem(PASSWORD_KEY) || ""}`,
      "content-type": "application/json",
    },
  });
  if (res.status === 401) {
    logout();
    throw new UnauthorizedError("Mot de passe incorrect");
  }
  if (res.status === 429) {
    throw new Error("Trop d'essais, réessaie dans 15 minutes");
  }
  if (!res.ok) {
    throw new Error(`Erreur serveur (${res.status})`);
  }
  return res;
};

export const login = async (password: string) => {
  localStorage.setItem(PASSWORD_KEY, password);
  await request("/api/auth");
  loggedIn = true;
  notify();
  await refreshDrawings();
};

export const logout = () => {
  localStorage.removeItem(PASSWORD_KEY);
  loggedIn = false;
  drawings = null;
  setCurrent(null);
};

export const refreshDrawings = async () => {
  drawings = await (await request("/api/drawings")).json();
  notify();
};

export const renameDrawing = async (id: string, name: string) => {
  await request(`/api/drawings/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
  drawings = (drawings || []).map((d) => (d.id === id ? { ...d, name } : d));
  if (current?.id === id) {
    setCurrent({ id, name });
  } else {
    notify();
  }
};

export const deleteDrawing = async (id: string) => {
  await request(`/api/drawings/${id}`, { method: "DELETE" });
  drawings = (drawings || []).filter((d) => d.id !== id);
  if (current?.id === id) {
    setCurrent(null);
  } else {
    notify();
  }
};

// --- saving ------------------------------------------------------------------

type Snapshot = { scene: string; thumbnail: string | null };

const blobToDataURL = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

const snapshot = async (
  elements: readonly OrderedExcalidrawElement[],
  appState: AppState,
  files: BinaryFiles,
): Promise<Snapshot> => {
  const scene = serializeAsJSON(elements, appState, files, "local");
  const visible = elements.filter(
    (el) => !el.isDeleted,
  ) as NonDeletedExcalidrawElement[];
  let thumbnail: string | null = null;
  if (visible.length) {
    try {
      // always rendered light; the sidebar inverts it in dark mode
      const blob = await exportScene({
        type: "png",
        data: { elements: visible, files },
        config: {
          maxWidthOrHeight: THUMB_SIZE,
          padding: 16,
          theme: "light",
          canvasBackgroundColor: appState.viewBackgroundColor,
        },
      });
      thumbnail = await blobToDataURL(blob);
    } catch (error) {
      console.warn("thumbnail failed", error);
    }
  }
  return { scene, thumbnail };
};

let timer: ReturnType<typeof setTimeout> | null = null;
let pendingArgs: Parameters<typeof scheduleSave> | null = null;
// what was last saved/loaded: element versions + background
let lastKey = "";
const keyOf = (
  elements: readonly ExcalidrawElement[],
  appState: Pick<AppState, "viewBackgroundColor">,
) => `${hashElementsVersion(elements)}:${appState.viewBackgroundColor}`;
let saving: Promise<void> = Promise.resolve();

const put = async (id: string, name: string, snap: Snapshot, key: string) => {
  setStatus({ state: "saving" });
  try {
    const res = await request(`/api/drawings/${id}`, {
      method: "PUT",
      body: JSON.stringify({ name, ...snap }),
    });
    const meta = await res.json();
    lastKey = key;
    upsertDrawing({ ...meta, thumbnail: snap.thumbnail });
    setStatus({ state: "saved", at: meta.updatedAt });
  } catch (error: any) {
    setStatus({ state: "error", message: error.message });
    throw error;
  }
};

/** Saves the scheduled change now (before switching drawing, etc.). */
const flush = async () => {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  const args = pendingArgs;
  pendingArgs = null;
  const target = current;
  if (args && target) {
    saving = saving.then(async () => {
      const key = keyOf(args[0], args[1]);
      if (key !== lastKey) {
        await put(target.id, target.name, await snapshot(...args), key).catch(
          () => {},
        );
      }
    });
  }
  await saving;
};

/** Called from the editor's onChange: saves the open drawing after a pause. */
export function scheduleSave(
  elements: readonly OrderedExcalidrawElement[],
  appState: AppState,
  files: BinaryFiles,
) {
  if (!current || !loggedIn) {
    return;
  }
  pendingArgs = [elements, appState, files];
  if (timer) {
    clearTimeout(timer);
  }
  timer = setTimeout(flush, SAVE_DELAY);
}

/** Saves what is on the canvas as a new drawing, then auto-saves it. */
export const saveCurrentAs = async (
  api: ExcalidrawImperativeAPI,
  name = UNTITLED,
) => {
  await flush();
  const id = crypto.randomUUID();
  const elements = api.getSceneElementsIncludingDeleted();
  const appState = api.getAppState();
  await put(
    id,
    name,
    await snapshot(elements, appState, api.getFiles()),
    keyOf(elements, appState),
  );
  setCurrent({ id, name });
  return id;
};

/** Clears the canvas and starts a new, empty drawing. */
export const createDrawing = async (api: ExcalidrawImperativeAPI) => {
  await flush();
  setCurrent(null);
  api.resetScene();
  api.history.clear();
  return saveCurrentAs(api);
};

export const openDrawing = async (api: ExcalidrawImperativeAPI, id: string) => {
  if (current?.id === id) {
    return;
  }
  await flush();
  const drawing: ServerDrawing & { scene: string } = await (
    await request(`/api/drawings/${id}`)
  ).json();
  const data = await loadFromBlob(
    new Blob([drawing.scene], { type: "application/json" }),
    null,
    null,
  );
  // detach first so loading the scene isn't saved into the previous drawing
  setCurrent(null);
  api.updateScene({
    elements: data.elements,
    appState: data.appState,
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  });
  api.addFiles(Object.values(data.files));
  api.history.clear();
  lastKey = keyOf(data.elements, data.appState);
  setCurrent({ id: drawing.id, name: drawing.name });
  setStatus({ state: "saved", at: drawing.updatedAt });
};
