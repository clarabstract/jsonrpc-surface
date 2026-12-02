// Loaded with `node --test --test-global-setup=test/support/global-setup.ts`:
// one Postgres cluster for the whole run, stopped when every file is done.
import { startCluster, stopCluster } from './cluster.ts';

export async function globalSetup(): Promise<void> {
  await startCluster();
}

export async function globalTeardown(): Promise<void> {
  await stopCluster();
}
