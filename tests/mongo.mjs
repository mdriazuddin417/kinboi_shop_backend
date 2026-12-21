import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MongoClient } from "mongodb";

async function availablePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// Use a private process and data directory. Never use the configured shop URI.
export async function startMongo() {
  const port = await availablePort();
  const dir = await mkdtemp(join(tmpdir(), "kinboi-test-"));
  const uri = `mongodb://127.0.0.1:${port}/kinboi_test`;
  const child = spawn(
    "mongod",
    [
      "--bind_ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--dbpath",
      dir,
      "--logpath",
      join(dir, "mongo.log"),
      "--wiredTigerCacheSizeGB",
      "0.25",
    ],
    { stdio: "inherit" },
  );
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });

  async function stop() {
    await client.close();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  }

  try {
    await once(child, "spawn");
    await client.connect();
    return { uri, stop, stores: client.db().collection("stores") };
  } catch (error) {
    await stop();
    throw error;
  }
}
