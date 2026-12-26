import { parentPort } from "node:worker_threads";
import { database } from "./ledger.mjs";

const db = database(30_000);

const insert = db.prepare(`INSERT INTO ledger
  (at,seq,kind,project,card,session,actor,provider,model,ok,ms,tokens_in,tokens_out,cost_usd,meta,correlation_id,source,source_id)
  VALUES(:at,:seq,:kind,:project,:card,:session,:actor,:provider,:model,:ok,:ms,:tokens_in,:tokens_out,:cost_usd,:meta,:correlation_id,:source,:source_id) ON CONFLICT(source,source_id) DO NOTHING`);
parentPort.on("message", (rows) => {
  db.exec("BEGIN IMMEDIATE");
  const failed = [];
  for (const [i, row] of rows.entries()) {
    try {
      insert.run(row);
    } catch {
      failed.push(i);
    }
  }
  db.exec("COMMIT");

  parentPort.postMessage(failed);
});
