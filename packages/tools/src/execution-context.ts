import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type {
  ITool,
  IToolExecutor,
  ToolContext,
  ToolExecutionRequest,
  ToolExecutionResult,
} from "@jarvis/core";

/**
 * The execution id is chosen once, at the executor boundary, and is what the
 * `tool.execute` audit row carries. The executor itself is byte-pinned, so the
 * handoff to a tool's `ToolContext` lives in this adapter instead: it gives the
 * inner executor an id when the caller did not supply one, holds that id for
 * the duration of the call, and writes it into the context immediately before
 * the tool sees that context.
 *
 * Nothing here changes permission checks, approvals, gating or the result. A
 * tool reached without this adapter still gets exactly the context the executor
 * built; it simply has no id to claim work with.
 */
const executionIds = new AsyncLocalStorage<string>();

export function withToolExecutionId(executor: IToolExecutor): IToolExecutor {
  return {
    async execute(request: ToolExecutionRequest): Promise<ToolExecutionResult> {
      const executionId = request.executionId ?? randomUUID();
      return executionIds.run(executionId, () => executor.execute({ ...request, executionId }));
    },
  };
}

interface ToolLookup {
  get(toolId: string): ITool | undefined;
}

function wrapTool(tool: ITool): ITool {
  return new Proxy(tool, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property === "execute" && typeof value === "function") {
        // Intercept the call the executor already makes. This adapter does not
        // start an execution: `ToolExecutor` still owns the call site and every
        // check around it. It only hands the id chosen by `withToolExecutionId`
        // to the context before the tool receives it.
        return new Proxy(value, {
          apply(original, _thisArg, args: [Record<string, unknown>, ToolContext]) {
            const context = args[1];
            const executionId = executionIds.getStore();
            if (executionId !== undefined && context.executionId === undefined) {
              Object.defineProperty(context, "executionId", {
                value: executionId,
                enumerable: true,
                configurable: true,
                writable: true,
              });
            }
            return Reflect.apply(original, target, args);
          },
        });
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Wrap the lookup handed to `ToolExecutor` so every tool it resolves sees the
 * id held by `withToolExecutionId` in its context. All other members pass
 * through unchanged.
 */
export function exposeToolExecutionId<T extends ToolLookup>(registry: T): T {
  return new Proxy(registry, {
    get(target, property, receiver) {
      if (property === "get") {
        return (toolId: string) => {
          const tool = target.get(toolId);
          return tool ? wrapTool(tool) : undefined;
        };
      }
      if (property === "getAll") {
        const getAll = (target as unknown as { getAll?: () => ITool[] }).getAll;
        if (typeof getAll === "function") return () => getAll.call(target).map(wrapTool);
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
