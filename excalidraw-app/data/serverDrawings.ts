import { CaptureUpdateAction } from "@excalidraw/excalidraw";
import { loadFromBlob } from "@excalidraw/excalidraw/data/blob";
import { serializeAsJSON } from "@excalidraw/excalidraw/data/json";

import type { OrderedExcalidrawElement } from "@excalidraw/element/types";
import type {
  AppState,
  BinaryFiles,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";

// Drawings saved on our own server (see server/server.mjs).
export type ServerDrawing = {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
};

export type SaveStatus =
  | { state: "idle" }
  | { state: "saving" }
  | { state: "saved"; at: number }
  | { state: "error"; message: string };

const PASSWORD_KEY = "excalidraw-server-password";
const CURRENT_KEY = "excalidraw-server-current";
const SAVE_DELAY = 2000;

export class UnauthorizedError extends Error {}

const getPassword = () => localStorage.getItem(PASSWORD_KEY) || "";

const request = async (path: string, init: RequestInit = {}) => {
  const res = await fetch(path, {
    ...init,
    headers: {
      authorization: `Bearer ${getPassword()}`,
      "content-type": "application/json",
    },
  });
  if (res.status === 401) {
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
  try {
    await request("/api/auth");
  } catch (error) {
    localStorage.removeItem(PASSWORD_KEY);
    throw error;
  }
};

export const logout = () => {
  localStorage.removeItem(PASSWORD_KEY);
  setCurrent(null);
};

export const hasPassword = () => !!getPassword();

export const listDrawings = async (): Promise<ServerDrawing[]> =>
  (await request("/api/drawings")).json();

export const renameDrawing = async (id: string, name: string) => {
  await request(`/api/drawings/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
  if (current?.id === id) {
    setCurrent({ id, name });
  }
};

export const deleteDrawing = async (id: string) => {
  await request(`/api/drawings/${id}`, { method: "DELETE" });
  if (current?.id === id) {
    setCurrent(null);
  }
};

// --- current drawing (the one being auto-saved) -----------------------------

type Current = { id: string; name: string } | null;

let current: Current = (() => {
  try {
    return JSON.parse(localStorage.getItem(CURRENT_KEY) || "null");
  } catch {
    return null;
  }
})();
let status: SaveStatus = { state: "idle" };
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
    setStatus({ state: "idle" });
  }
  notify();
};

// --- auto-save ---------------------------------------------------------------

let timer: ReturnType<typeof setTimeout> | null = null;
let pending: { id: string; name: string; scene: string } | null = null;
let lastSaved = "";

const flush = async () => {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  const job = pending;
  pending = null;
  if (!job || job.scene === lastSaved) {
    return;
  }
  setStatus({ state: "saving" });
  try {
    await request(`/api/drawings/${job.id}`, {
      method: "PUT",
      body: JSON.stringify({
        // a rename may have happened since the save was scheduled
        name: current?.id === job.id ? current.name : job.name,
        scene: job.scene,
      }),
    });
    lastSaved = job.scene;
    setStatus({ state: "saved", at: Date.now() });
  } catch (error: any) {
    setStatus({ state: "error", message: error.message });
  }
};

const serialize = (
  elements: readonly OrderedExcalidrawElement[],
  appState: AppState,
  files: BinaryFiles,
) => serializeAsJSON(elements, appState, files, "local");

/** Called from the editor's onChange: saves the current drawing after a pause. */
export const scheduleSave = (
  elements: readonly OrderedExcalidrawElement[],
  appState: AppState,
  files: BinaryFiles,
) => {
  if (!current || !hasPassword()) {
    return;
  }
  const { id, name } = current;
  // serializing on every onChange is costly: do it once the user pauses
  if (timer) {
    clearTimeout(timer);
  }
  timer = setTimeout(() => {
    pending = { id, name, scene: serialize(elements, appState, files) };
    flush();
  }, SAVE_DELAY);
};

const newId = () => crypto.randomUUID();

/** Saves what is on the canvas as a new server drawing and auto-saves it. */
export const saveCurrentAs = async (
  api: ExcalidrawImperativeAPI,
  name: string,
) => {
  await flush();
  const id = newId();
  pending = {
    id,
    name,
    scene: serialize(api.getSceneElements(), api.getAppState(), api.getFiles()),
  };
  lastSaved = "";
  await flush();
  if (status.state === "error") {
    throw new Error(status.message);
  }
  setCurrent({ id, name });
};

/** Clears the canvas and starts a new, empty server drawing. */
export const createDrawing = async (
  api: ExcalidrawImperativeAPI,
  name: string,
) => {
  await flush();
  setCurrent(null);
  api.resetScene();
  api.history.clear();
  await saveCurrentAs(api, name);
};

export const openDrawing = async (api: ExcalidrawImperativeAPI, id: string) => {
  await flush();
  const res = await request(`/api/drawings/${id}`);
  const drawing: ServerDrawing & { scene: string } = await res.json();
  const data = await loadFromBlob(
    new Blob([drawing.scene], { type: "application/json" }),
    null,
    null,
  );
  // stop auto-saving the previous drawing before the scene changes
  setCurrent(null);
  api.updateScene({
    elements: data.elements,
    appState: data.appState,
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  });
  api.addFiles(Object.values(data.files));
  api.history.clear();
  lastSaved = drawing.scene;
  setCurrent({ id: drawing.id, name: drawing.name });
  setStatus({ state: "saved", at: drawing.updatedAt });
};

/** Detaches the canvas from the server drawing (stops auto-save). */
export const detach = async () => {
  await flush();
  setCurrent(null);
};
