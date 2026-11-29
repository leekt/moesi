import type { Address, Hex } from "cetane";
import { keccak256 } from "cetane/utils";
import { MoesiManifestError } from "../errors.js";
import {
  compareAscii,
  deepFreeze,
  hashCanonical,
  mapArrayElements,
  snapshotArray,
} from "../internal.js";
import { parseAccountModules } from "../modules/codec.js";
import { parseConfigurationBatch, validateConfigurationBatches } from "./batch.js";
import { manifestBytesLength, parseManifestBytes, resolveManifestResource } from "./interpolate.js";
import { parseConfigurationPeers, requiredConfigurationPeers } from "./peers.js";
import { deriveManagedDeploymentOrder } from "./runtime-prerequisites.js";
import { compileResourceChecks, parseSemanticChecks } from "./semantic.js";
import { deriveResourceAddress } from "./target.js";
import type {
  Create2FactoryDeployment,
  DeploymentRecipe,
  ManagedDeployment,
  ManifestCallCheck,
  ManifestConfigurationRule,
  ManifestEnforcement,
  ManifestExternalResource,
  ManifestManagedResource,
  ManifestSender,
  ManifestStorageCheck,
  MoesiManifest,
  ResolvedMoesiManifest,
} from "./types.js";
import { MOESI_MANIFEST_VERSION } from "./types.js";

declare const parsedManifestBrand: unique symbol;

export interface ParsedManifest extends ResolvedMoesiManifest {
  readonly [parsedManifestBrand]: true;
  readonly manifestHash: Hex;
}

const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const HEX_PATTERN = /^0x(?:[0-9a-fA-F]{2})*$/;
const BYTES32_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const UINT256_PATTERN = /^(?:0|[1-9][0-9]{0,77})$/;
const MAX_UINT256 = (1n << 256n) - 1n;
const EMPTY_CODE_HASH = keccak256("0x");
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const RESOURCE_ID_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,126}[a-zA-Z0-9])?$/;
const ACCOUNT_ID_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9._:-]{0,126}[a-zA-Z0-9])?$/;
const ownedManifests = new WeakSet<object>();

export function parseManifest(input: MoesiManifest): ParsedManifest;
export function parseManifest(input: unknown): ParsedManifest {
  if (typeof input === "object" && input !== null && ownedManifests.has(input))
    return input as ParsedManifest;
  const record = manifestRecord(input, "manifest", "invalid_manifest");
  if (record.version !== MOESI_MANIFEST_VERSION) {
    throw new MoesiManifestError(
      "unsupported_manifest_version",
      "manifest.version",
      `manifest version must be ${MOESI_MANIFEST_VERSION}`,
    );
  }
  manifestKeys(record, ["version", "contracts"], "manifest");
  const contractEntries = snapshotArray(record.contracts);
  if (contractEntries === null || contractEntries.length === 0) {
    throw new MoesiManifestError(
      "invalid_manifest",
      "manifest.contracts",
      "at least one contract is required",
    );
  }
  const seen = new Set<string>();
  const seenTargets = new Set<Address>();
  const sourceContracts = mapArrayElements(contractEntries, (entry, index) => {
    const path = `manifest.contracts[${index}]`;
    const contract = manifestRecord(entry, path, "invalid_resource");
    if (typeof contract.id !== "string" || !RESOURCE_ID_PATTERN.test(contract.id)) {
      throw new MoesiManifestError("invalid_resource", `${path}.id`, "resource id is invalid");
    }
    if (seen.has(contract.id)) {
      throw new MoesiManifestError(
        "duplicate_resource",
        `${path}.id`,
        `duplicate resource ${contract.id}`,
      );
    }
    seen.add(contract.id);
    const resource =
      contract.kind === "managed"
        ? parseManagedResource(contract, path)
        : contract.kind === "external"
          ? parseExternalResource(contract, path)
          : null;
    if (resource === null) {
      throw new MoesiManifestError("invalid_resource", `${path}.kind`, "resource kind is invalid");
    }
    const target = deriveResourceAddress(resource);
    if (seenTargets.has(target)) {
      throw new MoesiManifestError(
        "duplicate_resource",
        resource.kind === "external" ? `${path}.address` : `${path}.deployment`,
        `multiple resources target address ${target}`,
      );
    }
    seenTargets.add(target);
    return resource;
  });
  const addresses = new Map(
    sourceContracts.map((resource) => [resource.id, deriveResourceAddress(resource)]),
  );
  const contracts = sourceContracts.map((resource, index) => {
    const resolved = resolveManifestResource(resource, addresses);
    compileResourceChecks(resolved, `manifest.contracts[${index}].semanticChecks`);
    return resolved;
  });
  contracts.sort((left, right) => compareAscii(left.id, right.id));
  for (const resource of contracts) {
    if (resource.kind === "managed") validateConfigurationBatches(resource.configuration);
  }
  deriveManagedDeploymentOrder(contracts);
  const payload = { version: MOESI_MANIFEST_VERSION, contracts } as const;
  requiredConfigurationPeers(payload);
  const parsed = deepFreeze({
    ...payload,
    manifestHash: hashCanonical(payload),
  }) as unknown as ParsedManifest;
  ownedManifests.add(parsed);
  return parsed;
}

export interface PredictedResourceAddress {
  readonly resourceId: string;
  readonly address: Address;
}

/** Validate the entire dependency closure and predict exact addresses without RPC or authority. */
export function predictManifestAddresses(
  input: MoesiManifest,
): readonly PredictedResourceAddress[] {
  const manifest = parseManifest(input);
  return deepFreeze(
    manifest.contracts.map((resource) => ({
      resourceId: resource.id,
      address: deriveResourceAddress(resource),
    })),
  );
}

function parseManagedResource(
  contract: Record<string, unknown>,
  path: string,
): ManifestManagedResource {
  manifestKeys(
    contract,
    [
      "kind",
      "id",
      "deployment",
      "expectedRuntimeCodeHash",
      "configuration",
      "checks",
      "storageChecks",
      "semanticChecks",
      "accountModules",
      "sender",
      "enforcement",
    ],
    path,
  );
  const recipe = parseRecipeFields(contract, path);
  const enforcement =
    contract.enforcement === undefined
      ? undefined
      : parseEnforcement(contract.enforcement, `${path}.enforcement`);
  const fields = {
    ...(contract.accountModules === undefined
      ? {}
      : { accountModules: parseModuleExpectation(contract.accountModules, path) }),
    semanticChecks: parseSemanticChecks(contract.semanticChecks, `${path}.semanticChecks`),
    expectedRuntimeCodeHash: parseExpectedRuntimeCodeHash(contract, path),
    configuration: parseConfiguration(contract.configuration, `${path}.configuration`),
    checks: parseReadOnlyCallChecks(contract.checks, `${path}.checks`),
    storageChecks: parseStorageWordChecks(contract.storageChecks, `${path}.storageChecks`),
  } as const;
  return {
    kind: "managed",
    id: contract.id as string,
    ...recipe,
    ...fields,
    ...(enforcement === undefined ? {} : { enforcement }),
  };
}

/** Shared authoring/manifest boundary; no runtime expectation is synthesized. */
export function parseDeploymentRecipe(input: unknown): DeploymentRecipe {
  const record = manifestRecord(input, "recipe", "invalid_deployment");
  manifestKeys(record, ["deployment", "sender"], "recipe");
  return deepFreeze(parseRecipeFields(record, "recipe"));
}

function parseRecipeFields(contract: Record<string, unknown>, path: string): DeploymentRecipe {
  const deployment = parseDeployment(contract.deployment, `${path}.deployment`);
  const sender =
    contract.sender === undefined ? undefined : parseSender(contract.sender, `${path}.sender`);
  const requireSender = (): ManifestSender => {
    if (sender === undefined || sender.address === ZERO_ADDRESS) {
      throw new MoesiManifestError(
        "invalid_sender",
        `${path}.sender`,
        "sender-protected CreateX deployment requires a non-zero exact sender",
      );
    }
    return sender;
  };
  const optionalSender = sender === undefined ? {} : { sender };
  switch (deployment.kind) {
    case "createx-create2-v1":
    case "createx-create3-v1":
      return { deployment, sender: requireSender() };
    case "createx-create2-sender-crosschain-v1":
    case "createx-create3-sender-crosschain-v1":
      return { deployment, sender: requireSender() };
    case "createx-create2-unguarded-v1":
    case "createx-create3-unguarded-v1":
      return { deployment, ...optionalSender };
    case "createx-create2-crosschain-v1":
    case "createx-create3-crosschain-v1":
      return { deployment, ...optionalSender };
    case "create2-factory-v1":
      return { deployment, ...optionalSender };
  }
}

function parseExternalResource(
  contract: Record<string, unknown>,
  path: string,
): ManifestExternalResource {
  manifestKeys(
    contract,
    [
      "kind",
      "id",
      "address",
      "expectedRuntimeCodeHash",
      "checks",
      "storageChecks",
      "semanticChecks",
      "accountModules",
    ],
    path,
  );
  const address = manifestAddress(contract.address, `${path}.address`, "invalid_resource");
  if (address === ZERO_ADDRESS) {
    throw new MoesiManifestError(
      "invalid_resource",
      `${path}.address`,
      "external resource address must not be zero",
    );
  }
  return {
    kind: "external",
    id: contract.id as string,
    address,
    ...(contract.accountModules === undefined
      ? {}
      : { accountModules: parseModuleExpectation(contract.accountModules, path) }),
    semanticChecks: parseSemanticChecks(contract.semanticChecks, `${path}.semanticChecks`),
    expectedRuntimeCodeHash: parseExpectedRuntimeCodeHash(contract, path),
    checks: parseReadOnlyCallChecks(contract.checks, `${path}.checks`),
    storageChecks: parseStorageWordChecks(contract.storageChecks, `${path}.storageChecks`),
  };
}

function parseReadOnlyCallChecks(value: unknown, path: string): ManifestCallCheck[] {
  const entries = snapshotArray(value);
  if (entries === null) {
    throw new MoesiManifestError("invalid_resource", path, "checks must be an array");
  }
  const seen = new Set<string>();
  const checks = mapArrayElements(entries, (entry, index) => {
    const itemPath = `${path}[${index}]`;
    const check = manifestRecord(entry, itemPath, "invalid_resource");
    manifestKeys(check, ["id", "caller", "readData", "expectedResult"], itemPath);
    if (typeof check.id !== "string" || !RESOURCE_ID_PATTERN.test(check.id)) {
      throw new MoesiManifestError("invalid_resource", `${itemPath}.id`, "check id is invalid");
    }
    if (seen.has(check.id)) {
      throw new MoesiManifestError(
        "invalid_resource",
        `${itemPath}.id`,
        `duplicate check ${check.id}`,
      );
    }
    seen.add(check.id);
    const caller = manifestAddress(check.caller, `${itemPath}.caller`, "invalid_resource");
    if (caller === ZERO_ADDRESS) {
      throw new MoesiManifestError(
        "invalid_resource",
        `${itemPath}.caller`,
        "check caller must not be zero",
      );
    }
    const readData = parseManifestBytes(check.readData, `${itemPath}.readData`);
    if (manifestBytesLength(readData) < 4) {
      throw new MoesiManifestError(
        "invalid_resource",
        `${itemPath}.readData`,
        "readData must include a selector",
      );
    }
    const expectedResult = parseManifestBytes(check.expectedResult, `${itemPath}.expectedResult`);
    if (manifestBytesLength(expectedResult) === 0) {
      throw new MoesiManifestError(
        "invalid_resource",
        `${itemPath}.expectedResult`,
        "expectedResult must not be empty",
      );
    }
    return { id: check.id, caller, readData, expectedResult };
  });
  return checks.sort((left, right) => compareAscii(left.id, right.id));
}

function parseStorageWordChecks(value: unknown, path: string): ManifestStorageCheck[] {
  const entries = snapshotArray(value);
  if (entries === null) {
    throw new MoesiManifestError("invalid_resource", path, "storageChecks must be an array");
  }
  const seenIds = new Set<string>();
  const seenSlots = new Set<Hex>();
  const checks = mapArrayElements(entries, (entry, index) => {
    const itemPath = `${path}[${index}]`;
    const check = manifestRecord(entry, itemPath, "invalid_resource");
    manifestKeys(check, ["id", "slot", "expectedWord"], itemPath);
    if (typeof check.id !== "string" || !RESOURCE_ID_PATTERN.test(check.id)) {
      throw new MoesiManifestError(
        "invalid_resource",
        `${itemPath}.id`,
        "storage check id is invalid",
      );
    }
    if (seenIds.has(check.id)) {
      throw new MoesiManifestError(
        "invalid_resource",
        `${itemPath}.id`,
        `duplicate storage check ${check.id}`,
      );
    }
    seenIds.add(check.id);
    const slot = manifestBytes32(check.slot, `${itemPath}.slot`, "invalid_resource");
    if (seenSlots.has(slot)) {
      throw new MoesiManifestError(
        "invalid_resource",
        `${itemPath}.slot`,
        `duplicate storage slot ${slot}`,
      );
    }
    seenSlots.add(slot);
    const expectedWord = parseManifestBytes(check.expectedWord, `${itemPath}.expectedWord`);
    if (manifestBytesLength(expectedWord) !== 32) {
      throw new MoesiManifestError(
        "invalid_resource",
        `${itemPath}.expectedWord`,
        "expected storage word must be exactly 32 bytes",
      );
    }
    return {
      id: check.id,
      slot,
      expectedWord,
    };
  });
  return checks.sort((left, right) => compareAscii(left.id, right.id));
}

function parseExpectedRuntimeCodeHash(contract: Record<string, unknown>, path: string): Hex {
  const expectedRuntimeCodeHash = manifestBytes32(
    contract.expectedRuntimeCodeHash,
    `${path}.expectedRuntimeCodeHash`,
    "invalid_resource",
  );
  if (expectedRuntimeCodeHash === EMPTY_CODE_HASH) {
    throw new MoesiManifestError(
      "invalid_resource",
      `${path}.expectedRuntimeCodeHash`,
      "expected runtime code must not be empty",
    );
  }
  return expectedRuntimeCodeHash;
}

function parseSender(value: unknown, path: string): ManifestSender {
  const record = manifestRecord(value, path, "invalid_sender");
  if (record.kind === "owner-eoa") {
    manifestKeys(record, ["kind", "address"], path);
    return {
      kind: "owner-eoa",
      address: manifestAddress(record.address, `${path}.address`, "invalid_sender"),
    };
  }
  if (record.kind === "smart-account") {
    manifestKeys(record, ["kind", "accountId", "address"], path);
    if (typeof record.accountId !== "string" || !ACCOUNT_ID_PATTERN.test(record.accountId)) {
      throw new MoesiManifestError("invalid_sender", `${path}.accountId`, "account id is invalid");
    }
    const address = manifestAddress(record.address, `${path}.address`, "invalid_sender");
    if (address === ZERO_ADDRESS) {
      throw new MoesiManifestError("invalid_sender", `${path}.address`, "account address is zero");
    }
    return { kind: "smart-account", accountId: record.accountId, address };
  }
  throw new MoesiManifestError("invalid_sender", `${path}.kind`, "sender kind is invalid");
}

function parseEnforcement(value: unknown, path: string): ManifestEnforcement {
  const record = manifestRecord(value, path, "invalid_enforcement");
  manifestKeys(record, ["callScope", "expiry", "operationLimit"], path);
  if (
    record.callScope !== "required-onchain" &&
    record.callScope !== "interactive-review-sufficient"
  ) {
    throw new MoesiManifestError(
      "invalid_enforcement",
      `${path}.callScope`,
      "callScope is invalid",
    );
  }
  if (record.expiry !== "required" && record.expiry !== "optional") {
    throw new MoesiManifestError("invalid_enforcement", `${path}.expiry`, "expiry is invalid");
  }
  if (record.operationLimit !== "required" && record.operationLimit !== "optional") {
    throw new MoesiManifestError(
      "invalid_enforcement",
      `${path}.operationLimit`,
      "operationLimit is invalid",
    );
  }
  return {
    callScope: record.callScope,
    expiry: record.expiry,
    operationLimit: record.operationLimit,
  };
}

function parseConfiguration(value: unknown, path: string): ManifestConfigurationRule[] {
  const entries = snapshotArray(value);
  if (entries === null) {
    throw new MoesiManifestError("invalid_resource", path, "configuration must be an array");
  }
  const seen = new Set<string>();
  const configuration = mapArrayElements(entries, (entry, index) => {
    const itemPath = `${path}[${index}]`;
    const rule = manifestRecord(entry, itemPath, "invalid_resource");
    manifestKeys(
      rule,
      ["id", "readData", "expectedResult", "writeData", "value", "batch", "after"],
      itemPath,
    );
    if (typeof rule.id !== "string" || !RESOURCE_ID_PATTERN.test(rule.id)) {
      throw new MoesiManifestError(
        "invalid_resource",
        `${itemPath}.id`,
        "configuration id is invalid",
      );
    }
    if (seen.has(rule.id)) {
      throw new MoesiManifestError(
        "invalid_resource",
        `${itemPath}.id`,
        `duplicate configuration ${rule.id}`,
      );
    }
    seen.add(rule.id);
    const readData = parseManifestBytes(rule.readData, `${itemPath}.readData`);
    const writeData = parseManifestBytes(rule.writeData, `${itemPath}.writeData`);
    if (manifestBytesLength(readData) < 4) {
      throw new MoesiManifestError(
        "invalid_resource",
        `${itemPath}.readData`,
        "readData must include a selector",
      );
    }
    if (manifestBytesLength(writeData) < 4) {
      throw new MoesiManifestError(
        "invalid_resource",
        `${itemPath}.writeData`,
        "writeData must include a selector",
      );
    }
    if (
      typeof rule.value !== "string" ||
      !UINT256_PATTERN.test(rule.value) ||
      BigInt(rule.value) > MAX_UINT256
    ) {
      throw new MoesiManifestError(
        "invalid_resource",
        `${itemPath}.value`,
        "configuration value must be a canonical decimal uint256 string",
      );
    }
    return {
      id: rule.id,
      readData,
      expectedResult: parseManifestBytes(rule.expectedResult, `${itemPath}.expectedResult`),
      writeData,
      value: rule.value,
      ...(rule.after === undefined
        ? {}
        : { after: parseConfigurationPeers(rule.after, `${itemPath}.after`) }),
      ...(rule.batch === undefined
        ? {}
        : { batch: parseConfigurationBatch(rule.batch, `${itemPath}.batch`) }),
    };
  });
  // Declaration order is semantic: configuration writes execute in the order
  // the manifest declares them, so the parser must preserve it.
  return configuration;
}

const CREATEX_ENTROPY_PATTERN = /^0x[0-9a-fA-F]{22}$/;

function parseDeployment(value: unknown, path: string): ManagedDeployment {
  const record = manifestRecord(value, path, "invalid_deployment");
  if (record.kind === "create2-factory-v1") {
    manifestKeys(record, ["kind", "salt", "initCode", "value", "requiresRuntime"], path);
    return {
      kind: "create2-factory-v1",
      salt: manifestBytes32(record.salt, `${path}.salt`, "invalid_deployment"),
      ...parseDeploymentCommon(record, path),
    } satisfies Create2FactoryDeployment;
  }

  if (
    record.kind === "createx-create2-v1" ||
    record.kind === "createx-create3-v1" ||
    record.kind === "createx-create2-unguarded-v1" ||
    record.kind === "createx-create3-unguarded-v1"
  ) {
    manifestKeys(record, ["kind", "entropy", "initCode", "value", "requiresRuntime"], path);
    return {
      kind: record.kind,
      entropy: parseCreateXEntropy(record.entropy, path),
      ...parseDeploymentCommon(record, path),
    } satisfies ManagedDeployment;
  }

  if (
    record.kind === "createx-create2-crosschain-v1" ||
    record.kind === "createx-create3-crosschain-v1" ||
    record.kind === "createx-create2-sender-crosschain-v1" ||
    record.kind === "createx-create3-sender-crosschain-v1"
  ) {
    manifestKeys(
      record,
      ["kind", "chainId", "entropy", "initCode", "value", "requiresRuntime"],
      path,
    );
    if (
      typeof record.chainId !== "number" ||
      !Number.isSafeInteger(record.chainId) ||
      record.chainId <= 0
    ) {
      throw new MoesiManifestError(
        "invalid_deployment",
        `${path}.chainId`,
        "crosschain-protected CreateX chainId must be a positive safe integer",
      );
    }
    return {
      kind: record.kind,
      chainId: record.chainId,
      entropy: parseCreateXEntropy(record.entropy, path),
      ...parseDeploymentCommon(record, path),
    } satisfies ManagedDeployment;
  }

  throw new MoesiManifestError("invalid_deployment", `${path}.kind`, "deployment kind is invalid");
}

function parseCreateXEntropy(entropy: unknown, path: string): Hex {
  if (typeof entropy !== "string" || !CREATEX_ENTROPY_PATTERN.test(entropy)) {
    throw new MoesiManifestError(
      "invalid_deployment",
      `${path}.entropy`,
      "CreateX entropy must be exactly 11 bytes of hex",
    );
  }
  return entropy.toLowerCase() as Hex;
}

function parseDeploymentCommon(
  record: Record<string, unknown>,
  path: string,
): Pick<ManagedDeployment, "initCode" | "value" | "requiresRuntime"> {
  const initCode = manifestHex(record.initCode, `${path}.initCode`, "invalid_deployment");
  if (initCode === "0x") {
    throw new MoesiManifestError(
      "invalid_deployment",
      `${path}.initCode`,
      "initCode must not be empty",
    );
  }
  if (
    typeof record.value !== "string" ||
    !UINT256_PATTERN.test(record.value) ||
    BigInt(record.value) > MAX_UINT256
  ) {
    throw new MoesiManifestError(
      "invalid_deployment",
      `${path}.value`,
      "deployment value must be a canonical decimal uint256 string",
    );
  }
  return {
    initCode,
    value: record.value,
    requiresRuntime: parseRuntimePrerequisites(record.requiresRuntime, `${path}.requiresRuntime`),
  };
}

function parseRuntimePrerequisites(value: unknown, path: string): string[] {
  const entries = snapshotArray(value);
  if (entries === null) {
    throw new MoesiManifestError("invalid_deployment", path, "requiresRuntime must be an array");
  }
  const seen = new Set<string>();
  const prerequisites = mapArrayElements(entries, (entry, index) => {
    const itemPath = `${path}[${index}]`;
    if (typeof entry !== "string" || !RESOURCE_ID_PATTERN.test(entry)) {
      throw new MoesiManifestError(
        "invalid_deployment",
        itemPath,
        "runtime prerequisite resource id is invalid",
      );
    }
    if (seen.has(entry)) {
      throw new MoesiManifestError(
        "invalid_deployment",
        itemPath,
        `duplicate runtime prerequisite ${entry}`,
      );
    }
    seen.add(entry);
    return entry;
  });
  return prerequisites.sort(compareAscii);
}

function manifestRecord(
  value: unknown,
  path: string,
  code:
    | "invalid_manifest"
    | "invalid_resource"
    | "invalid_deployment"
    | "invalid_sender"
    | "invalid_enforcement",
): Record<string, unknown> {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new MoesiManifestError(code, path, `${path} must be a record`);
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new MoesiManifestError(code, path, `${path} must be a plain record`);
    }
    const snapshot = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value)) snapshot[key] = Reflect.get(value, key);
    return snapshot;
  } catch (error) {
    if (error instanceof MoesiManifestError) throw error;
    throw new MoesiManifestError(code, path, `${path} must be a readable plain record`);
  }
}

function manifestKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(record).find((key) => !allowedSet.has(key));
  if (unknown) {
    throw new MoesiManifestError(
      "unknown_field",
      `${path}.${unknown}`,
      `unknown field ${path}.${unknown}`,
    );
  }
}

function manifestAddress(
  value: unknown,
  path: string,
  code: "invalid_resource" | "invalid_deployment" | "invalid_sender",
): Address {
  if (typeof value !== "string" || !ADDRESS_PATTERN.test(value)) {
    throw new MoesiManifestError(code, path, "address is invalid");
  }
  return value.toLowerCase() as Address;
}

function manifestHex(
  value: unknown,
  path: string,
  code: "invalid_resource" | "invalid_deployment",
): Hex {
  if (typeof value !== "string" || !HEX_PATTERN.test(value)) {
    throw new MoesiManifestError(code, path, "hex value is invalid");
  }
  return value.toLowerCase() as Hex;
}

function manifestBytes32(
  value: unknown,
  path: string,
  code: "invalid_resource" | "invalid_deployment",
): Hex {
  if (typeof value !== "string" || !BYTES32_PATTERN.test(value)) {
    throw new MoesiManifestError(code, path, "bytes32 value is invalid");
  }
  return value.toLowerCase() as Hex;
}

function parseModuleExpectation(value: unknown, path: string) {
  try {
    return parseAccountModules(value);
  } catch {
    throw new MoesiManifestError(
      "invalid_resource",
      `${path}.accountModules`,
      "account module expectation is invalid",
    );
  }
}
