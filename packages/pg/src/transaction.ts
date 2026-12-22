import type { Pool, PoolClient } from "pg";

/** Runs `fn` between `begin` and `commit` on a client of its own, and rolls back if it throws. */
export async function transaction<T>(
  pool: Pick<Pool, "connect">,
  fn: (client: PoolClient) => Promise<T>,
  begin = "begin",
): Promise<T> {
  const client = await pool.connect();
  // The pool listens for errors only on idle clients: without this, a dropped connection exits the process.
  let broken: Error | undefined;
  const lost = (error: Error) => {
    broken = error;
  };
  client.on("error", lost);
  try {
    await client.query(begin);
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (error) {
    // After pg's query_timeout the query is still running, and a rollback would only wait behind it.
    if (error instanceof Error && error.message === "Query read timeout") lost(error);
    else await client.query("rollback").catch(lost);
    throw error;
  } finally {
    client.off("error", lost);
    // Destroys a client that is gone or may still be in the transaction, instead of pooling it.
    client.release(broken);
  }
}
