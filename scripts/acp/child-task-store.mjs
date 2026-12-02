// Provider-neutral ACP child-task persistence is packaged by the optional
// Desktop feature; this re-export keeps the CLI control path on the same code.
export { createChildTaskStore, ChildTaskStoreError } from "../../linux-features/acp-task-ui/child-task-store.mjs";
