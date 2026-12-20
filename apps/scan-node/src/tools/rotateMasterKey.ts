/**
 * Entry point of `rotate-master-key`. It runs unconditionally rather than behind
 * `import.meta.main`, which `bun run` leaves false in the pruned image: a silent no-op would let an
 * operator believe the keys were re-wrapped.
 */
import { rotateMasterKeyCommand } from "./rotateMasterKeyCommand";

process.exit(await rotateMasterKeyCommand(process.env, (line) => console.error(line)));
