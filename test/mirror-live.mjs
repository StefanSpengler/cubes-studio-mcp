/**
 * Run the code mirror against the Studio that is open right now, without
 * restarting the MCP server that is serving it.
 *
 *   node test/mirror-live.mjs <mirror-dir> [seconds] [ignore,dotted.paths]
 *
 * Commands go to the running bridge through /rpc; the watcher pushes to a port
 * this script opens. State lives under <mirror-dir>/../.mirror-live-state, so
 * the real CUBES_MCP_HOME is only read for the bridge token. Prints one line per
 * event, and tells the watcher to stop before it exits.
 */
import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const [dirArg, secondsArg, ignoreArg] = process.argv.slice(2);
if (!dirArg) {
  console.error("usage: node test/mirror-live.mjs <mirror-dir> [seconds] [ignore,paths]");
  process.exit(2);
}
const dir = resolve(dirArg);
const seconds = Number(secondsArg ?? 60);
const bridgePort = Number(process.env.CUBES_MCP_PORT ?? 44820);
const token = readFileSync(join(process.env.CUBES_MCP_HOME || join(homedir(), ".cubesmcp"), "token"), "utf8").trim();

const state = join(dirname(dir), ".mirror-live-state");
mkdirSync(state, { recursive: true });
process.env.CUBES_MCP_HOME = state;

const { CodeMirror, MARKER } = await import("../dist/code-mirror.js");
const { placeKeyOf } = await import("../dist/script-history.js");

async function rpc(tool, args, timeoutMs) {
  const res = await fetch(`http://127.0.0.1:${bridgePort}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ tool, args, timeoutMs }),
  });
  const body = await res.json();
  if (!body.ok) throw new Error(`rpc ${tool} failed: ${JSON.stringify(body).slice(0, 300)}`);
  return body.result;
}

let handler = null;
const pushToken = "live-test";
const http = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    const body = JSON.parse(raw);
    const reply = handler ? await handler(body) : { ok: false, stop: true };
    console.log(
      `${new Date().toISOString().slice(11, 23)} push changed=${body.changed.length} index=${body.index ? body.index.length : "-"}` +
        `${body.full ? " full" : ""}${body.more ? " more" : ""} -> ${JSON.stringify(reply)}`,
    );
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(reply));
  });
});
await new Promise((r) => http.listen(0, "127.0.0.1", r));

const transport = {
  connected: true,
  writeEnabled: true,
  send: rpc,
  pushEndpoint: () => ({ url: `http://127.0.0.1:${http.address().port}/mirror`, token: pushToken }),
  onPush: (h) => (handler = h),
};

const place = await rpc("eval", { luau: "return { placeId = game.PlaceId, placeName = game.Name }" });
const key = placeKeyOf(place.placeId, place.placeName);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, MARKER), "");
writeFileSync(
  join(state, "mirror.json"),
  JSON.stringify({ places: { [key]: { dir, ignore: ignoreArg ? ignoreArg.split(",") : [] } } }),
);

const mirror = new CodeMirror(transport, { tickMs: 2_000, quietMs: 4_000 });
mirror.start();
await mirror.tick();
console.log(`mirroring ${key} into ${dir} for ${seconds}s`);

setTimeout(async () => {
  console.log("status", JSON.stringify(await mirror.status()));
  mirror.stop();
  // With no handler the next push is answered `stop`, and the watcher removes itself.
  await new Promise((r) => setTimeout(r, 2_500));
  http.close();
  process.exit(0);
}, seconds * 1000);
