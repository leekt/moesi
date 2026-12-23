import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExecutionPacking, MoesiExecutionProvider, ReviewedPlan } from "moesi";
import { CliError, OAATH_AUTHORIZATION_ERROR_CODES } from "./errors.js";

export type CliOAAthPermission =
  | {
      readonly status: "requested" | "reused";
      readonly grantReference: string;
    }
  | {
      readonly status: "pending";
      readonly requestId: string;
      readonly expiresAt: number;
    };
export interface CliOAAthRuntime {
  readonly provider: MoesiExecutionProvider;
  readonly authorize: (
    plan: ReviewedPlan,
    packing: ExecutionPacking,
  ) => Promise<CliOAAthPermission>;
  readonly close: () => Promise<void>;
}
export type CliOAAthRuntimeFactory = (clientModule: string) => Promise<CliOAAthRuntime>;

/** The explicit local module owns SDK composition and durable stores. */
export const createCliOAAthRuntime: CliOAAthRuntimeFactory = async (clientModule) => {
  const adapter = await import("@moesi/oaath").catch(() => {
    throw new CliError("oaath_adapter_unavailable", "install the optional OAAth adapter");
  });
  let options: Parameters<typeof adapter.createOAAthExecutionProvider>[0];
  let client: typeof options.oaath;
  let close: () => Promise<void>;
  // Only the CLI chooses this code. Even a thrown object's properties may be unsafe.
  let stage:
    | "oaath_client_load_failed"
    | "oaath_client_factory_invalid"
    | "oaath_client_open_failed"
    | "oaath_client_invalid" = "oaath_client_load_failed";
  try {
    const module: unknown = await import(pathToFileURL(resolve(clientModule)).href);
    stage = "oaath_client_factory_invalid";
    const open: unknown = Reflect.get(module as object, "openOAAth");
    if (typeof open !== "function") throw new Error("invalid_factory");
    stage = "oaath_client_open_failed";
    options = await open();
    stage = "oaath_client_invalid";
    client = Object.getOwnPropertyDescriptor(options, "oaath")?.value;
    const method = Object.getOwnPropertyDescriptor(client, "close")?.value;
    if (typeof method !== "function") throw new Error("invalid_client");
    close = async () => {
      await method.call(client);
    };
  } catch {
    throw new CliError(stage, "OAAth client module could not be opened");
  }
  try {
    const provider = adapter.createOAAthExecutionProvider(options);
    const account = options.account ? Object.freeze({ ...options.account }) : undefined;
    return Object.freeze({
      provider,
      async authorize(plan: ReviewedPlan, packing: ExecutionPacking) {
        if (!("connect" in client))
          throw new CliError(
            "oaath_permission_unavailable",
            "owner execution needs no session permission; run apply to review it",
          );
        try {
          return await adapter.requestOAAthPlanPermission({
            oaath: client,
            plans: [plan],
            packing,
            ...(account ? { account } : {}),
          });
        } catch (error) {
          const code =
            error instanceof adapter.OAAthAdapterError
              ? OAATH_AUTHORIZATION_ERROR_CODES.find((known) => known === error.code)
              : undefined;
          throw new CliError(code ?? "oaath_permission_failed", "OAAth permission request failed");
        }
      },
      async close() {
        try {
          await close();
        } catch {
          throw new CliError("oaath_cleanup_failed", "OAAth client close failed");
        }
      },
    });
  } catch {
    await close().catch(() => {});
    throw new CliError("oaath_client_invalid", "OAAth client is invalid");
  }
};
