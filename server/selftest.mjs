// Run with: node --test server/selftest.mjs
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createApp } from "./server.mjs";

const setup = async () => {
  const dir = await mkdtemp(join(tmpdir(), "exca-"));
  await mkdir(join(dir, "build/assets"), { recursive: true });
  await writeFile(join(dir, "build/index.html"), "<html>app</html>");
  await writeFile(join(dir, "build/assets/a.js"), "x");
  await writeFile(join(dir, "secret.txt"), "nope");
  const server = createApp({
    staticDir: join(dir, "build"),
    dataDir: join(dir, "data"),
    password: "pw",
  }).listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = (path, opts = {}, pw = "pw") =>
    fetch(base + path, {
      ...opts,
      headers: { authorization: `Bearer ${pw}`, ...opts.headers },
    });
  return { server, base, api };
};

test("static files, SPA fallback and no path traversal", async () => {
  const { server, base } = await setup();
  try {
    assert.equal(await (await fetch(`${base}/`)).text(), "<html>app</html>");
    assert.equal(
      await (await fetch(`${base}/some/route`)).text(),
      "<html>app</html>",
    );
    const asset = await fetch(`${base}/assets/a.js`);
    assert.match(asset.headers.get("cache-control"), /immutable/);
    const evil = await fetch(`${base}/..%2fsecret.txt`);
    assert.notEqual(await evil.text(), "nope");
  } finally {
    server.close();
  }
});

test("drawings CRUD with password", async () => {
  const { server, api } = await setup();
  try {
    assert.equal((await api("/api/drawings", {}, "bad")).status, 401);
    assert.equal((await api("/api/auth")).status, 204);
    assert.deepEqual(await (await api("/api/drawings")).json(), []);

    const scene = JSON.stringify({ type: "excalidraw", elements: [] });
    const put = await api("/api/drawings/abc-1", {
      method: "PUT",
      body: JSON.stringify({
        name: "Mon dessin",
        scene,
        thumbnail: "data:image/png;base64,AAAA",
      }),
    });
    assert.equal(put.status, 200);
    const [listed] = await (await api("/api/drawings")).json();
    assert.equal(listed.thumbnail, "data:image/png;base64,AAAA");

    // a non-PNG "thumbnail" is dropped, never stored
    await api("/api/drawings/abc-1", {
      method: "PUT",
      body: JSON.stringify({
        name: "Mon dessin",
        scene,
        thumbnail: "javascript:alert(1)",
      }),
    });
    const [noThumb] = await (await api("/api/drawings")).json();
    assert.equal(noThumb.thumbnail, null);

    const got = await (await api("/api/drawings/abc-1")).json();
    assert.equal(got.name, "Mon dessin");
    assert.equal(got.scene, scene);

    await api("/api/drawings/abc-1", {
      method: "PATCH",
      body: JSON.stringify({ name: "Renommé" }),
    });
    const list = await (await api("/api/drawings")).json();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, "Renommé");

    assert.equal(
      (await api("/api/drawings/abc-1", { method: "PUT", body: "{}" })).status,
      400,
    );
    assert.equal((await api("/api/drawings/..%2fx")).status, 404);

    assert.equal(
      (await api("/api/drawings/abc-1", { method: "DELETE" })).status,
      204,
    );
    assert.equal((await api("/api/drawings/abc-1")).status, 404);
  } finally {
    server.close();
  }
});

test("locks out after repeated wrong passwords", async () => {
  const { server, api } = await setup();
  try {
    for (let i = 0; i < 10; i++) {
      await api("/api/auth", {}, "bad");
    }
    assert.equal((await api("/api/auth")).status, 429);
  } finally {
    server.close();
  }
});

test("collab storage: no password, validated paths, round trip", async () => {
  const { server, base } = await setup();
  try {
    const scene = JSON.stringify({
      sceneVersion: 3,
      iv: "aXY=",
      ciphertext: "Y3Q=",
    });
    assert.equal((await fetch(`${base}/api/collab/scenes/room1`)).status, 404);
    const put = await fetch(`${base}/api/collab/scenes/room1`, {
      method: "PUT",
      body: scene,
    });
    assert.equal(put.status, 204);
    assert.equal(
      await (await fetch(`${base}/api/collab/scenes/room1`)).text(),
      scene,
    );
    assert.equal(
      (
        await fetch(`${base}/api/collab/scenes/room1`, {
          method: "PUT",
          body: "{}",
        })
      ).status,
      400,
    );

    const bytes = new Uint8Array([1, 2, 3, 255]);
    await fetch(`${base}/api/collab/files/files/rooms/room1/f1`, {
      method: "PUT",
      body: bytes,
    });
    const got = await fetch(`${base}/api/collab/files/files/rooms/room1/f1`);
    assert.deepEqual(new Uint8Array(await got.arrayBuffer()), bytes);

    assert.equal(
      (await fetch(`${base}/api/collab/files/..%2f..%2fx`)).status,
      404,
    );
    assert.equal((await fetch(`${base}/api/collab/other/x`)).status, 404);
  } finally {
    server.close();
  }
});
