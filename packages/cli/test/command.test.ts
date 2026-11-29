import { MAX_MANIFEST_TEXT_BYTES, parseReviewedPlan, type ReviewedPlan } from "moesi";
import { describe, expect, it, vi } from "vitest";
import type { CliIo } from "../src/command.js";
import { runCli } from "../src/command.js";
import type { CliFetch } from "../src/rpc.js";

const BLOCK_HASH = `0x${"11".repeat(32)}`;
const RUNTIME_HASH = "0x07ad118d6cc8642c86c03827f276d8b791a65e5c99a3845faf186be720a1455d";
const CREATE2_FACTORY = "0x4e59b44847b379578588920ca78fbf26c0b4956c";
const EXTERNAL_ADDRESS = `0x${"ee".repeat(20)}`;
const CHECK_CALLER = `0x${"aa".repeat(20)}`;
const CHECK_DATA = "0x5c975abb";
const EXPECTED_CHECK_RESULT = `0x${"00".repeat(31)}01`;
const DRIFTED_CHECK_RESULT = `0x${"00".repeat(32)}`;
const STORAGE_SLOT = `0x${"00".repeat(31)}01`;
const EXPECTED_STORAGE_WORD = `0x${"00".repeat(31)}2a`;
const DRIFTED_STORAGE_WORD = `0x${"00".repeat(32)}`;
const CREATE2_FACTORY_RUNTIME =
  "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";

describe("manifest text and stdin", () => {
  it.each(["semanticChecks", "accountModules"])(
    "reports invalid %s before RPC without echoing its value",
    async (field) => {
      const contract = JSON.parse(manifest()).contracts[0];
      const fetcher = vi.fn(async () => {
        throw new Error("unexpected_rpc");
      });
      const invalid = harness({
        source: manifest({ contracts: [{ ...contract, [field]: "private-field-value" }] }),
        fetch: fetcher,
      });
      expect(await runCli(planArguments(), invalid.io)).toBe(1);
      expect(invalid.stderr()).toMatch(
        new RegExp(`^Location: manifest\\..*\\.${field}$|^Location: manifest\\.${field}$`, "m"),
      );
      expect(invalid.stderr()).not.toContain("private-field-value");
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it("gives YAML stdin and JSON files the same exact plan", async () => {
    const json = harness();
    expect(await runCli(planArguments(["--json"]), json.io)).toBe(2);
    const yaml = `version: moesi.manifest/v8\ncontracts:\n  - ${JSON.stringify(JSON.parse(manifest()).contracts[0])}\n`;
    const stdin = harness();
    const readStdin = vi.fn(async () => yaml);
    const readFile = vi.fn(async () => {
      throw new Error("unexpected_file_read");
    });
    const args = planArguments(["--json"]).map((value) => (value === "./moesi.json" ? "-" : value));
    expect(await runCli(args, { ...stdin.io, readStdin, readFile })).toBe(2);
    expect(JSON.parse(stdin.stdout())).toEqual(JSON.parse(json.stdout()));
    expect(readStdin).toHaveBeenCalledTimes(1);
    expect(readFile).not.toHaveBeenCalled();
  });

  it.each(["version: a\nversion: b", "---\na: 1\n---\nb: 2", "a: !secret never-print-this"])(
    "fails malformed documents before RPC or authority",
    async (source) => {
      const fetcher = vi.fn(async () => {
        throw new Error("unexpected_rpc");
      });
      const h = harness({ source, fetch: fetcher });
      expect(await runCli(planArguments(["--json"]), h.io)).toBe(1);
      expect(JSON.parse(h.stderr()).error.code).toBe("invalid_manifest_document");
      expect(h.stderr()).not.toContain("never-print-this");
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it("bounds stdin content and sanitizes read failures", async () => {
    const h = harness();
    const fetcher = vi.fn(async () => {
      throw new Error("unexpected_rpc");
    });
    const args = planArguments(["--json"]).map((value) => (value === "./moesi.json" ? "-" : value));
    expect(
      await runCli(args, {
        ...h.io,
        fetch: fetcher,
        readStdin: async () => "x".repeat(MAX_MANIFEST_TEXT_BYTES + 1),
      }),
    ).toBe(1);
    expect(JSON.parse(h.stderr()).error.code).toBe("manifest_source_too_large");
    expect(fetcher).not.toHaveBeenCalled();
    const failed = harness();
    expect(
      await runCli(args, {
        ...failed.io,
        readStdin: async () => {
          throw new Error("private stdin error");
        },
      }),
    ).toBe(1);
    expect(JSON.parse(failed.stderr()).error.code).toBe("manifest_read_failed");
    expect(failed.stderr()).not.toContain("private stdin error");
  });
});

function manifest(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: "moesi.manifest/v8",
    contracts: [
      {
        kind: "managed",
        id: "counter",
        deployment: {
          kind: "create2-factory-v1",
          requiresRuntime: [],
          salt: `0x${"bb".repeat(32)}`,
          initCode: "0x60006000",
          value: "0",
        },
        expectedRuntimeCodeHash: RUNTIME_HASH,
        configuration: [],
        checks: [],
        storageChecks: [],
      },
    ],
    ...overrides,
  });
}

function rpc(
  options: {
    readonly code?: unknown;
    readonly factoryCode?: unknown;
    readonly call?: unknown;
    readonly storage?: unknown;
    readonly blockError?: unknown;
    readonly codeError?: unknown;
    readonly callError?: unknown;
    readonly storageError?: unknown;
    readonly rpcChainId?: number;
    readonly requests?: RpcRequest[];
  } = {},
): CliFetch {
  return (async (_input, init) => {
    const request = JSON.parse(String(init?.body)) as RpcRequest;
    options.requests?.push(request);
    if (request.method === "eth_chainId") {
      return response(request.id, undefined, `0x${(options.rpcChainId ?? 8453).toString(16)}`);
    }
    if (request.method === "eth_getBlockByNumber") {
      return response(request.id, options.blockError, {
        number: "0x10",
        hash: BLOCK_HASH,
      });
    }
    if (request.method === "eth_call") {
      return response(request.id, options.callError, options.call ?? "0x");
    }
    if (request.method === "eth_getStorageAt") {
      return response(request.id, options.storageError, options.storage ?? EXPECTED_STORAGE_WORD);
    }
    const target = Array.isArray(request.params) ? request.params[0] : undefined;
    return response(
      request.id,
      options.codeError,
      target === CREATE2_FACTORY
        ? (options.factoryCode ?? CREATE2_FACTORY_RUNTIME)
        : (options.code ?? "0x"),
    );
  }) as CliFetch;
}

function response(id: number, error: unknown, result: unknown): Response {
  return new Response(
    JSON.stringify(
      error === undefined ? { jsonrpc: "2.0", id, result } : { jsonrpc: "2.0", id, error },
    ),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function harness(options: { source?: string; fetch?: CliFetch } = {}): {
  io: CliIo;
  stdout: () => string;
  stderr: () => string;
} {
  const out: string[] = [];
  const error: string[] = [];
  return {
    io: {
      stdout: (text) => out.push(text),
      stderr: (text) => error.push(text),
      async readFile() {
        return options.source ?? manifest();
      },
      fetch: options.fetch ?? rpc(),
    },
    stdout: () => out.join(""),
    stderr: () => error.join(""),
  };
}

const planArguments = (extra: readonly string[] = []): string[] => [
  "plan",
  "--manifest",
  "./moesi.json",
  "--chain",
  "8453=https://rpc.example/path?key=supersecret",
  ...extra,
];

describe("moesi CLI", () => {
  it("prints focused help without reading files or contacting RPC", async () => {
    let reads = 0;
    const test = harness();
    const io: CliIo = {
      ...test.io,
      async readFile() {
        reads += 1;
        return manifest();
      },
    };

    expect(await runCli(["--help"], io)).toBe(0);
    expect(test.stdout()).toContain("moesi plan");
    expect(test.stdout()).toContain("moesi inspect");
    expect(test.stdout()).toContain("moesi verify");
    expect(test.stdout()).toContain("moesi apply");
    expect(test.stdout()).toContain("moesi resume");
    expect(test.stdout()).toContain("moesi status");
    expect(test.stderr()).toBe("");
    expect(reads).toBe(0);
  });

  it("prints a deterministic human plan and returns 2 when changes exist", async () => {
    const requests: RpcRequest[] = [];
    const test = harness({ fetch: rpc({ requests }) });

    expect(await runCli(planArguments(), test.io)).toBe(2);
    expect(test.stdout()).toContain("disposition changes");
    expect(test.stdout()).toContain("steps 1");
    expect(test.stdout()).toContain("8453 counter");
    expect(test.stdout()).toContain("strategy=create2-factory-v1");
    expect(test.stdout()).toContain("capability create2-factory-v1 available");
    expect(test.stdout()).not.toContain("supersecret");
    expect(test.stderr()).toBe("");
    expect(requests.map(({ method }) => method)).toEqual([
      "eth_chainId",
      "eth_getBlockByNumber",
      "eth_chainId",
      "eth_getCode",
      "eth_chainId",
      "eth_getCode",
    ]);
    expect(requests[3]?.params[1]).toEqual({ blockHash: BLOCK_HASH, requireCanonical: true });
    expect(requests[5]?.params).toEqual([
      CREATE2_FACTORY,
      { blockHash: BLOCK_HASH, requireCanonical: true },
    ]);
  });

  it("shows missing-resource work as blocked when the canonical factory is absent", async () => {
    const test = harness({ fetch: rpc({ factoryCode: "0x" }) });

    expect(await runCli(planArguments(), test.io)).toBe(3);
    expect(test.stdout()).toContain("disposition blocked");
    expect(test.stdout()).toContain("steps 0");
    expect(test.stdout()).toContain("blocked 1");
    expect(test.stdout()).toContain("capability create2-factory-v1 missing");
    expect(test.stderr()).toBe("");
  });

  it("shows an exact-address external resource as verify-only without factory authority", async () => {
    const requests: RpcRequest[] = [];
    const test = harness({
      source: manifest({
        contracts: [
          {
            kind: "external",
            id: "registry",
            address: EXTERNAL_ADDRESS,
            expectedRuntimeCodeHash: RUNTIME_HASH,
            checks: [],
            storageChecks: [],
          },
        ],
      }),
      fetch: rpc({ code: "0x", requests }),
    });

    expect(await runCli(planArguments(), test.io)).toBe(3);
    expect(test.stdout()).toContain("disposition blocked");
    expect(test.stdout()).toContain("steps 0");
    expect(test.stdout()).toContain("blocked 1");
    expect(test.stdout()).toContain(
      `8453 registry ${EXTERNAL_ADDRESS} missing kind=external mode=verify-only execution-authority=none`,
    );
    expect(test.stdout()).not.toContain("capability create2-factory-v1");
    expect(requests.map(({ method }) => method)).toEqual([
      "eth_chainId",
      "eth_getBlockByNumber",
      "eth_chainId",
      "eth_getCode",
    ]);
    expect(test.stderr()).toBe("");
  });

  it("shows a managed deployment suppressed by a missing runtime prerequisite", async () => {
    const test = harness({
      source: manifest({
        contracts: [
          {
            kind: "managed",
            id: "counter",
            deployment: {
              kind: "create2-factory-v1",
              requiresRuntime: ["registry"],
              salt: `0x${"bb".repeat(32)}`,
              initCode: "0x60006000",
              value: "0",
            },
            expectedRuntimeCodeHash: RUNTIME_HASH,
            checks: [],
            storageChecks: [],
            configuration: [],
          },
          {
            kind: "external",
            id: "registry",
            address: EXTERNAL_ADDRESS,
            expectedRuntimeCodeHash: RUNTIME_HASH,
            checks: [],
            storageChecks: [],
          },
        ],
      }),
    });

    expect(await runCli(planArguments(), test.io)).toBe(3);
    expect(test.stdout()).toContain("disposition blocked");
    expect(test.stdout()).toContain("steps 0");
    expect(test.stdout()).toContain("blocked 2");
    expect(test.stdout()).toContain(
      "missing kind=managed deployment=blocked requires-runtime=registry",
    );
    expect(test.stderr()).toBe("");
  });

  it("counts external call and storage drift as blocked and uses exact read-only RPCs", async () => {
    const requests: RpcRequest[] = [];
    const test = harness({
      source: manifest({
        contracts: [
          {
            kind: "external",
            id: "registry",
            address: EXTERNAL_ADDRESS,
            expectedRuntimeCodeHash: RUNTIME_HASH,
            checks: [
              {
                id: "live",
                caller: CHECK_CALLER,
                readData: CHECK_DATA,
                expectedResult: EXPECTED_CHECK_RESULT,
              },
            ],
            storageChecks: [
              {
                id: "admin",
                slot: STORAGE_SLOT,
                expectedWord: EXPECTED_STORAGE_WORD,
              },
            ],
          },
        ],
      }),
      fetch: rpc({
        code: "0x6000",
        call: DRIFTED_CHECK_RESULT,
        storage: DRIFTED_STORAGE_WORD,
        requests,
      }),
    });

    expect(await runCli(planArguments(), test.io)).toBe(3);
    expect(test.stdout()).toContain("disposition blocked");
    expect(test.stdout()).toContain("steps 0");
    expect(test.stdout()).toContain("blocked 1");
    expect(test.stdout()).toContain(
      `8453 registry ${EXTERNAL_ADDRESS} drift kind=external mode=verify-only execution-authority=none`,
    );
    expect(test.stdout()).toContain(
      `storage-check 8453 registry admin slot=${STORAGE_SLOT} expected=${EXPECTED_STORAGE_WORD} remediation=none execution-authority=none`,
    );
    expect(test.stdout()).toContain(
      `storage-check-mismatch 8453 registry admin status=drifted slot=${STORAGE_SLOT} expected=${EXPECTED_STORAGE_WORD} observed=${DRIFTED_STORAGE_WORD} remediation=none execution-authority=none`,
    );
    expect(test.stdout()).not.toContain("capability create2-factory-v1");
    expect(requests.map(({ method }) => method)).toEqual([
      "eth_chainId",
      "eth_getBlockByNumber",
      "eth_chainId",
      "eth_getCode",
      "eth_chainId",
      "eth_getStorageAt",
      "eth_chainId",
      "eth_call",
    ]);
    expect(requests[5]?.params).toEqual([
      EXTERNAL_ADDRESS,
      STORAGE_SLOT,
      { blockHash: BLOCK_HASH, requireCanonical: true },
    ]);
    expect(requests[5]?.params).toHaveLength(3);
    expect(requests[7]?.params).toEqual([
      { from: CHECK_CALLER, to: EXTERNAL_ADDRESS, data: CHECK_DATA },
      { blockHash: BLOCK_HASH, requireCanonical: true },
    ]);
    expect(requests[7]?.params).toHaveLength(2);
    expect(test.stderr()).toBe("");
  });

  it("shows scrubbed external storage unreadable evidence and stops before later calls", async () => {
    const requests: RpcRequest[] = [];
    const test = harness({
      source: manifest({
        contracts: [
          {
            kind: "external",
            id: "registry",
            address: EXTERNAL_ADDRESS,
            expectedRuntimeCodeHash: RUNTIME_HASH,
            checks: [
              {
                id: "live",
                caller: CHECK_CALLER,
                readData: CHECK_DATA,
                expectedResult: EXPECTED_CHECK_RESULT,
              },
            ],
            storageChecks: [
              { id: "admin", slot: STORAGE_SLOT, expectedWord: EXPECTED_STORAGE_WORD },
            ],
          },
        ],
      }),
      fetch: rpc({
        code: "0x6000",
        storageError: { code: -32000, message: "credential-bearing storage failure" },
        requests,
      }),
    });

    expect(await runCli(planArguments(), test.io)).toBe(3);
    expect(test.stdout()).toContain(
      `storage-check-observation 8453 registry admin status=unreadable slot=${STORAGE_SLOT} expected=${EXPECTED_STORAGE_WORD} observed=unavailable reason=read-failed remediation=none execution-authority=none`,
    );
    expect(requests.map(({ method }) => method)).toEqual([
      "eth_chainId",
      "eth_getBlockByNumber",
      "eth_chainId",
      "eth_getCode",
      "eth_chainId",
      "eth_getStorageAt",
    ]);
    expect(test.stdout()).not.toContain("credential-bearing storage failure");
    expect(test.stderr()).toBe("");
  });

  it("keeps managed configuration repair separate from blocked read-only checks", async () => {
    const source = manifest({
      contracts: [
        {
          kind: "managed",
          id: "counter",
          deployment: {
            kind: "create2-factory-v1",
            requiresRuntime: [],
            salt: `0x${"bb".repeat(32)}`,
            initCode: "0x60006000",
            value: "0",
          },
          expectedRuntimeCodeHash: RUNTIME_HASH,
          configuration: [
            {
              id: "value",
              readData: "0x3fa4f245",
              expectedResult: EXPECTED_CHECK_RESULT,
              writeData: "0x55241077",
              value: "0",
            },
          ],
          checks: [
            {
              id: "live",
              caller: CHECK_CALLER,
              readData: CHECK_DATA,
              expectedResult: EXPECTED_CHECK_RESULT,
            },
          ],
          storageChecks: [{ id: "admin", slot: STORAGE_SLOT, expectedWord: EXPECTED_STORAGE_WORD }],
        },
      ],
    });
    const test = harness({
      source,
      fetch: rpc({
        code: "0x6000",
        call: DRIFTED_CHECK_RESULT,
        storage: DRIFTED_STORAGE_WORD,
      }),
    });

    expect(await runCli(planArguments(), test.io)).toBe(3);
    expect(test.stdout()).toContain("disposition partial");
    expect(test.stdout()).toContain("steps 1");
    expect(test.stdout()).toContain("blocked 1");
    expect(test.stdout()).toContain(
      `storage-check-mismatch 8453 counter admin status=drifted slot=${STORAGE_SLOT} expected=${EXPECTED_STORAGE_WORD} observed=${DRIFTED_STORAGE_WORD} remediation=none execution-authority=none`,
    );
    expect(test.stdout()).toContain(
      `call-check-mismatch 8453 counter live status=drifted simulation-caller=${CHECK_CALLER} readData=${CHECK_DATA} expected=${EXPECTED_CHECK_RESULT} observed=${DRIFTED_CHECK_RESULT} remediation=none execution-authority=none`,
    );
    expect(test.stdout()).toContain(
      `configuration-mismatch 8453 counter value status=drifted simulation-caller=0x0000000000000000000000000000000000000000 readData=0x3fa4f245 expected=${EXPECTED_CHECK_RESULT} observed=${DRIFTED_CHECK_RESULT} remediation=write-action`,
    );

    const json = harness({
      source,
      fetch: rpc({
        code: "0x6000",
        call: DRIFTED_CHECK_RESULT,
        storage: DRIFTED_STORAGE_WORD,
      }),
    });
    expect(await runCli(planArguments(["--json"]), json.io)).toBe(3);
    const reviewed = JSON.parse(json.stdout()).plan;
    expect(reviewed.cells[0]).toMatchObject({
      checks: [
        {
          id: "live",
          caller: CHECK_CALLER,
          readData: CHECK_DATA,
          expectedResult: EXPECTED_CHECK_RESULT,
        },
      ],
      storageChecks: [{ id: "admin", slot: STORAGE_SLOT, expectedWord: EXPECTED_STORAGE_WORD }],
      status: {
        kind: "drift",
        configurationMismatches: [{ id: "value" }],
        callMismatches: [{ id: "live" }],
        storageMismatches: [{ id: "admin" }],
      },
    });
    expect(reviewed.steps).toHaveLength(1);
    expect(reviewed.steps[0]).toMatchObject({ kind: "configure", configurationIds: ["value"] });
  });

  it("emits a JSON-safe converged plan with decimal snapshot numbers", async () => {
    const test = harness({ fetch: rpc({ code: "0x6000" }) });

    expect(await runCli(planArguments(["--json"]), test.io)).toBe(0);
    const output = JSON.parse(test.stdout()) as {
      version: string;
      plan: { disposition: string; snapshots: Array<{ blockNumber: string }> };
    };
    expect(output.version).toBe("moesi.cli-plan/v7");
    expect(output.plan.disposition).toBe("converged");
    expect(output.plan.snapshots[0]?.blockNumber).toBe("16");
    expect(parseReviewedPlan(output.plan as unknown as ReviewedPlan).planId).toBe(
      (output.plan as unknown as ReviewedPlan).planId,
    );
    expect(test.stderr()).toBe("");
  });

  it("keeps failed code reads as blocked unreadable evidence without leaking RPC details", async () => {
    const test = harness({
      fetch: rpc({ codeError: { code: -32000, message: "secret upstream provider body" } }),
    });

    expect(await runCli(planArguments(["--json"]), test.io)).toBe(3);
    expect(test.stdout()).toContain('"disposition":"blocked"');
    expect(test.stdout()).toContain('"reason":"read-failed"');
    expect(test.stdout()).not.toContain("secret upstream provider body");
    expect(test.stdout()).not.toContain("supersecret");
  });

  it("pins configuration reads and prints exact remediation work", async () => {
    const requests: RpcRequest[] = [];
    const source = JSON.parse(manifest()) as {
      contracts: Array<{ configuration: unknown[] }>;
    };
    source.contracts[0]!.configuration = [
      {
        id: "value",
        readData: "0x3fa4f245",
        expectedResult: `0x${"00".repeat(31)}2a`,
        writeData: `0x55241077${"00".repeat(31)}2a`,
        value: "0",
      },
    ];
    const test = harness({
      source: JSON.stringify(source),
      fetch: rpc({ code: "0x6000", call: `0x${"00".repeat(32)}`, requests }),
    });

    expect(await runCli(planArguments(["--json"]), test.io)).toBe(2);
    expect(JSON.parse(test.stdout()).plan.steps[0]).toMatchObject({
      kind: "configure",
      configurationIds: ["value"],
    });
    expect(requests.map(({ method }) => method)).toEqual([
      "eth_chainId",
      "eth_getBlockByNumber",
      "eth_chainId",
      "eth_getCode",
      "eth_chainId",
      "eth_call",
    ]);
    expect(requests[5]?.params).toEqual([
      {
        from: `0x${"00".repeat(20)}`,
        to: expect.stringMatching(/^0x[0-9a-f]{40}$/i),
        data: "0x3fa4f245",
      },
      { blockHash: BLOCK_HASH, requireCanonical: true },
    ]);
  });

  it("identifies the failed chain without persisting a partial plan or exposing RPC details", async () => {
    const failed = rpc({ blockError: { code: -32000, message: "credential-bearing block error" } });
    const healthy = rpc({ rpcChainId: 1, code: "0x6000" });
    const fetcher: CliFetch = (input, init) =>
      (new URL(String(input)).hostname === "healthy-rpc.example" ? healthy : failed)(input, init);
    const arguments_ = planArguments([
      "--chain",
      "1=https://healthy-rpc.example",
      "--out",
      "plan.json",
    ]);
    const writePlanFile = vi.fn(async () => {});
    const json = harness({ fetch: fetcher });
    expect(await runCli([...arguments_, "--json"], { ...json.io, writePlanFile })).toBe(1);
    expect(JSON.parse(json.stderr())).toEqual({
      version: "moesi.cli-error/v2",
      error: {
        code: "snapshot_unreadable",
        chainId: 8453,
        cause: {
          attempts: [{ endpoint: 0, category: "rpc-error", rpcCode: -32000, httpStatus: null }],
        },
      },
    });
    const human = harness({ fetch: fetcher });
    expect(await runCli(arguments_, { ...human.io, writePlanFile })).toBe(1);
    expect(human.stderr()).toMatch(
      /^Could not read a pinned snapshot for chain 8453\. Planning stopped before saving the plan\./,
    );
    expect(human.stderr()).toContain("MOESI_CLI_ERROR snapshot_unreadable chain=8453");
    expect(`${json.stderr()}${human.stderr()}`).not.toContain("credential-bearing block error");
    expect(`${json.stderr()}${human.stderr()}`).not.toContain("supersecret");
    expect(`${json.stdout()}${human.stdout()}`).toBe("");
    expect(writePlanFile).not.toHaveBeenCalled();
  });

  it("rejects an RPC bound to a different chain before observation", async () => {
    const requests: RpcRequest[] = [];
    const test = harness({ fetch: rpc({ rpcChainId: 1, requests }) });

    expect(await runCli(planArguments(["--json"]), test.io)).toBe(1);
    expect(JSON.parse(test.stderr()).error.code).toBe("snapshot_unreadable");
    expect(requests.map(({ method }) => method)).toEqual([
      "eth_chainId",
      "eth_chainId",
      "eth_chainId",
    ]);
  });

  it("rejects invalid manifests and arguments with stable codes", async () => {
    const invalidManifest = harness({ source: manifest({ schemaVersion: 1 }) });
    expect(await runCli(planArguments(["--json"]), invalidManifest.io)).toBe(1);
    expect(JSON.parse(invalidManifest.stderr()).error.code).toBe("unknown_field");

    const invalidArguments = harness();
    expect(
      await runCli(
        ["plan", "--manifest", "./moesi.json", "--chain", "1=https://user:pass@rpc.example"],
        invalidArguments.io,
      ),
    ).toBe(1);
    expect(invalidArguments.stderr()).toContain("MOESI_CLI_ERROR invalid_arguments\n");
    expect(invalidArguments.stderr()).toContain("HTTP(S) RPC URL without a username or password");
    expect(invalidArguments.stderr()).not.toContain("user:pass");
  });
});

describe("CLI workflow discovery and saved plans", () => {
  it.each(["plan", "check-parity", "inspect", "verify", "authorize", "apply", "resume", "status"])(
    "%s help is available before any file, network, signer, or store access",
    async (command) => {
      const test = harness();
      const forbidden = vi.fn(() => {
        throw new Error("unexpected authority access");
      });
      expect(
        await runCli([command, "--help"], {
          ...test.io,
          readFile: forbidden,
          fetch: forbidden,
          readEnv: forbidden,
          createRunStore: forbidden,
          createCetaneRuntime: forbidden,
          createOAAthRuntime: forbidden,
          writePlanFile: forbidden,
          installSignalHandlers: forbidden,
        }),
      ).toBe(0);
      expect(test.stdout()).toContain(`moesi ${command}`);
      expect(test.stdout()).toContain("Exit 0:");
      expect(test.stderr()).toBe("");
      expect(forbidden).not.toHaveBeenCalled();
    },
  );

  it("rejects a flag consumed as a manifest path before reading files or RPC", async () => {
    const test = harness();
    const forbidden = vi.fn(async () => {
      throw new Error("must not read");
    });
    expect(
      await runCli(["plan", "--manifest", "--json", "--chain", "1=https://rpc.example"], {
        ...test.io,
        readFile: forbidden,
        fetch: forbidden,
      }),
    ).toBe(1);
    expect(JSON.parse(test.stderr()).error.code).toBe("invalid_arguments");
    expect(forbidden).not.toHaveBeenCalled();
  });

  it.each([
    ["changes", "0x", 2],
    ["converged", "0x6000", 0],
    ["blocked", "0x6001", 3],
  ] as const)(
    "saves the exact %s artifact independently of human output",
    async (disposition, code, exit) => {
      const test = harness({ fetch: rpc({ code }) });
      const writePlanFile = vi.fn(async (_path: string, _source: string) => {});
      expect(
        await runCli(planArguments(["--out", "./reviewed.json"]), { ...test.io, writePlanFile }),
      ).toBe(exit);
      const [path, source] = writePlanFile.mock.calls[0]!;
      expect(path).toBe("./reviewed.json");
      const artifact = JSON.parse(source);
      expect(artifact.version).toBe("moesi.cli-plan/v7");
      expect(parseReviewedPlan(artifact.plan).disposition).toBe(disposition);
      expect(test.stdout()).toContain("Plan saved.");
      const inspected = harness({ source });
      expect(await runCli(["inspect", "--plan", path, "--json"], inspected.io)).toBe(0);
      expect(inspected.stdout()).toBe(source);
    },
  );

  it("keeps --out --json stdout identical to the saved artifact", async () => {
    const test = harness();
    const writePlanFile = vi.fn(async (_path: string, _source: string) => {});
    expect(
      await runCli(planArguments(["--out", "./plan.json", "--json"]), {
        ...test.io,
        writePlanFile,
      }),
    ).toBe(2);
    expect(test.stdout()).toBe(writePlanFile.mock.calls[0]![1]);
    expect(test.stderr()).toBe("");
  });
});

interface RpcRequest {
  readonly id: number;
  readonly method: string;
  readonly params: readonly unknown[];
}
