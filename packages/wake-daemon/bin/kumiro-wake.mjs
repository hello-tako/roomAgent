#!/usr/bin/env node
import process from "node:process";
const Controller = globalThis.AbortController;
import { writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { startDaemon, loadConfigFile, WakeStore, McpClient } from "../dist/index.js";
const [cmd, path = "kumiro-wake.config.json", id] = process.argv.slice(2);
const config = await loadConfigFile(path);
if (cmd === "status") {
  const store = new WakeStore(config.state_db_path);
  process.stdout.write(
    JSON.stringify({
      rooms: store.db.prepare("SELECT room_id,last_seen_seq,updated_at FROM room_cursors").all(),
      agents: store.db
        .prepare(
          "SELECT room_id,employee_id,last_dispatched_seq,in_flight_until_ms,consecutive_failures FROM agent_checkpoints",
        )
        .all(),
      breakers: store.db
        .prepare(
          "SELECT room_id,json_extract(state,'$.tripped_reason') AS reason FROM chain_states",
        )
        .all(),
    }) + "\n",
  );
  store.close();
} else if (cmd === "join") {
  const a = config.agents.find((a) => a.employee_id === id);
  if (!a || !process.env.KUMIRO_JOIN_CODE)
    throw new Error("Provide employee ID and KUMIRO_JOIN_CODE");
  const dir = join(homedir(), ".kumiro");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const mcp = new McpClient({ mcpUrl: config.mcp_url, bearer: "", employeeId: id });
  const { session } = await mcp.callTool("room_join", {
    join_code: process.env.KUMIRO_JOIN_CODE,
    display_name: a.name,
    client: { name: "kumiro-wake", version: "0.1.0" },
  });
  if (!session?.bearer || session.employee_id !== id) throw new Error("JOIN_MISMATCH");
  await writeFile(join(dir, id + ".json"), JSON.stringify(session), { mode: 0o600, flag: "wx" });
} else if (cmd === "start") {
  const controller = new Controller();
  for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => controller.abort());
  await startDaemon(config, controller.signal);
} else throw new Error("kumiro-wake start|status [config] or join <config> <employee_id>");
