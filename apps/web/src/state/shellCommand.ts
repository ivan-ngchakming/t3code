import { createShellCommandEnvironmentAtoms } from "@t3tools/client-runtime/state/shell-command";

import { connectionAtomRuntime } from "../connection/runtime";

export const shellCommandEnvironment = createShellCommandEnvironmentAtoms(connectionAtomRuntime);
