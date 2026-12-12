// Serves the built app, a small password-protected API to store drawings on
// disk (scene + meta + thumbnail files per drawing), and the storage used by
// live collaboration (replaces Firebase). No dependencies.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BODY = 50 * 1024 * 1024; // scenes embed images as data URLs
const ID_RE = /^[a-z0-9-]{1,64}$/;
const THUMB_RE = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;
const MAX_THUMB = 400 * 1024;
const COLLAB_SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_COLLAB_SCENE = 20 * 1024 * 1024;
const MAX_COLLAB_FILE = 10 * 1024 * 1024;
const MAX_FAILURES = 10;
const LOCK_MS = 15 * 60 * 1000;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

const sha = (s) => createHash("sha256").update(s).digest();

export const createApp = ({ staticDir, dataDir, password }) => {
  const root = resolve(staticDir);
  const failures = new Map(); // ip -> { count, until }

  const send = (res, status, body, headers = {}) => {
    const isJson = body !== undefined && typeof body !== "string";
    res.writeHead(status, {
      "content-type": isJson ? MIME[".json"] : "text/plain; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    });
    res.end(isJson ? JSON.stringify(body) : body);
  };

  const clientIp = (req) =>
    req.headers["cf-connecting-ip"] || req.socket.remoteAddress || "?";

  // returns null when authorized, otherwise the status code to send
  const checkAuth = (req) => {
    if (!password) {
      return 503;
    }
    const ip = clientIp(req);
    const entry = failures.get(ip);
    if (entry && entry.until > Date.now()) {
      return 429;
    }
    const given = String(req.headers.authorization || "").replace(
      /^Bearer /,
      "",
    );
    if (timingSafeEqual(sha(given), sha(password))) {
      failures.delete(ip);
      return null;
    }
    const count = (entry?.count || 0) + 1;
    failures.set(ip, {
      count: count >= MAX_FAILURES ? 0 : count,
      until: count >= MAX_FAILURES ? Date.now() + LOCK_MS : 0,
    });
    return 401;
  };

  const readBody = (req, max = MAX_BODY) =>
    new Promise((ok, fail) => {
      const chunks = [];
      let size = 0;
      req.on("data", (c) => {
        size += c.length;
        if (size > max) {
          fail(Object.assign(new Error("too large"), { status: 413 }));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => ok(Buffer.concat(chunks)));
      req.on("error", fail);
    });

  const metaPath = (id) => join(dataDir, `${id}.meta.json`);
  const scenePath = (id) => join(dataDir, `${id}.scene.json`);
  const thumbPath = (id) => join(dataDir, `${id}.thumb.txt`);

  const readThumb = async (id) => {
    try {
      return await readFile(thumbPath(id), "utf8");
    } catch {
      return null;
    }
  };

  // write to a temp file then rename, so a crash never leaves half a file
  const writeAtomic = async (path, data) => {
    const tmp = `${path}.${randomUUID()}.tmp`;
    await writeFile(tmp, data);
    await rename(tmp, path);
  };

  const readMeta = async (id) => {
    try {
      return JSON.parse(await readFile(metaPath(id), "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") {
        return null;
      }
      throw error;
    }
  };

  const parseInput = (text, { requireScene }) => {
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return null;
    }
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 200) {
      return null;
    }
    if (body.scene === undefined) {
      return requireScene ? null : { name };
    }
    if (typeof body.scene !== "string") {
      return null;
    }
    try {
      JSON.parse(body.scene);
    } catch {
      return null;
    }
    // a PNG data URL preview; anything else means "no preview"
    const thumbnail =
      typeof body.thumbnail === "string" &&
      body.thumbnail.length <= MAX_THUMB &&
      THUMB_RE.test(body.thumbnail)
        ? body.thumbnail
        : null;
    return { name, scene: body.scene, thumbnail };
  };

  const handleApi = async (req, res, path) => {
    const denied = checkAuth(req);
    if (denied) {
      return send(res, denied, { error: denied });
    }
    if (path === "/api/auth") {
      return send(res, 204);
    }
    await mkdir(dataDir, { recursive: true });

    if (path === "/api/drawings" && req.method === "GET") {
      const files = await readdir(dataDir);
      const list = [];
      for (const f of files) {
        if (f.endsWith(".meta.json")) {
          const meta = await readMeta(f.slice(0, -".meta.json".length));
          if (meta) {
            list.push({ ...meta, thumbnail: await readThumb(meta.id) });
          }
        }
      }
      list.sort((a, b) => b.updatedAt - a.updatedAt);
      return send(res, 200, list);
    }

    const id = path.slice("/api/drawings/".length);
    if (!path.startsWith("/api/drawings/") || !ID_RE.test(id)) {
      return send(res, 404, { error: 404 });
    }

    if (req.method === "GET") {
      const meta = await readMeta(id);
      if (!meta) {
        return send(res, 404, { error: 404 });
      }
      const scene = await readFile(scenePath(id), "utf8");
      return send(
        res,
        200,
        `${JSON.stringify(meta).slice(0, -1)},"scene":${JSON.stringify(
          scene,
        )}}`,
        {
          "content-type": MIME[".json"],
        },
      );
    }

    if (req.method === "PUT" || req.method === "PATCH") {
      const input = parseInput((await readBody(req)).toString("utf8"), {
        requireScene: req.method === "PUT",
      });
      if (!input) {
        return send(res, 400, { error: 400 });
      }
      const existing = await readMeta(id);
      if (req.method === "PATCH" && !existing) {
        return send(res, 404, { error: 404 });
      }
      const meta = {
        id,
        name: input.name,
        createdAt: existing?.createdAt || Date.now(),
        updatedAt: input.scene !== undefined ? Date.now() : existing.updatedAt,
      };
      if (input.scene !== undefined) {
        await writeAtomic(scenePath(id), input.scene);
        if (input.thumbnail) {
          await writeAtomic(thumbPath(id), input.thumbnail);
        } else {
          await rm(thumbPath(id), { force: true });
        }
      }
      await writeAtomic(metaPath(id), JSON.stringify(meta));
      return send(res, 200, meta);
    }

    if (req.method === "DELETE") {
      await rm(scenePath(id), { force: true });
      await rm(metaPath(id), { force: true });
      await rm(thumbPath(id), { force: true });
      return send(res, 204);
    }

    return send(res, 405, { error: 405 });
  };

  // Collaboration data is end-to-end encrypted by the browsers (the key is in
  // the room link and never reaches us), so it needs no password.
  const handleCollab = async (req, res, path) => {
    const [kind, ...segments] = path.slice("/api/collab/".length).split("/");
    const valid =
      (kind === "scenes" && segments.length === 1) ||
      (kind === "files" && segments.length >= 1 && segments.length <= 6);
    if (!valid || !segments.every((s) => COLLAB_SEGMENT_RE.test(s))) {
      return send(res, 404, { error: 404 });
    }
    const file =
      join(dataDir, "collab", kind, ...segments) +
      (kind === "scenes" ? ".json" : "");

    if (req.method === "GET") {
      let data;
      try {
        data = await readFile(file);
      } catch (error) {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") {
          return send(res, 404, { error: 404 });
        }
        throw error;
      }
      res.writeHead(200, {
        "content-type":
          kind === "scenes" ? MIME[".json"] : "application/octet-stream",
        // files are content-addressed: an id never changes content
        "cache-control":
          kind === "files" ? "public, max-age=31536000, immutable" : "no-store",
      });
      return res.end(data);
    }

    if (req.method === "PUT") {
      const body = await readBody(
        req,
        kind === "scenes" ? MAX_COLLAB_SCENE : MAX_COLLAB_FILE,
      );
      if (kind === "scenes") {
        let scene;
        try {
          scene = JSON.parse(body.toString("utf8"));
        } catch {
          return send(res, 400, { error: 400 });
        }
        if (
          typeof scene?.sceneVersion !== "number" ||
          typeof scene.iv !== "string" ||
          typeof scene.ciphertext !== "string"
        ) {
          return send(res, 400, { error: 400 });
        }
      }
      await mkdir(dirname(file), { recursive: true });
      await writeAtomic(file, body);
      return send(res, 204);
    }

    return send(res, 405, { error: 405 });
  };

  const serveStatic = async (res, urlPath) => {
    let file = resolve(root, `.${decodeURIComponent(urlPath)}`);
    if (file !== root && !file.startsWith(root + sep)) {
      return send(res, 403, "forbidden");
    }
    let data;
    try {
      data = await readFile(file);
    } catch {
      // SPA fallback: unknown paths get the app shell
      file = join(root, "index.html");
      data = await readFile(file);
    }
    const ext = extname(file);
    const immutable = urlPath.startsWith("/assets/") || ext === ".woff2";
    res.writeHead(200, {
      "content-type": MIME[ext] || "application/octet-stream",
      "cache-control": immutable
        ? "public, max-age=31536000, immutable"
        : "public, max-age=0, must-revalidate",
      "x-content-type-options": "nosniff",
      "referrer-policy": "origin",
      ...(ext === ".woff2" ? { "access-control-allow-origin": "*" } : {}),
    });
    res.end(data);
  };

  return createServer(async (req, res) => {
    try {
      const path = new URL(req.url, "http://x").pathname;
      if (path === "/api/auth" || path.startsWith("/api/drawings")) {
        return await handleApi(req, res, path);
      }
      if (path.startsWith("/api/collab/")) {
        return await handleCollab(req, res, path);
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        return send(res, 405, "method not allowed");
      }
      return await serveStatic(res, path === "/" ? "/index.html" : path);
    } catch (error) {
      if (!res.headersSent) {
        send(res, error.status || 500, { error: error.status || 500 });
      }
      if (!error.status) {
        console.error(error);
      }
    }
  });
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.DRAWINGS_PASSWORD) {
    console.warn("DRAWINGS_PASSWORD is not set: the drawings API is disabled");
  }
  const port = Number(process.env.PORT || 80);
  createApp({
    staticDir:
      process.env.STATIC_DIR ||
      fileURLToPath(new URL("./build", import.meta.url)),
    dataDir: process.env.DATA_DIR || "/data",
    password: process.env.DRAWINGS_PASSWORD,
  }).listen(port, () => console.log(`listening on :${port}`));
}
