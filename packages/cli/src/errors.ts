export const OAATH_AUTHORIZATION_ERROR_CODES = [
  "oaath_input_invalid",
  "oaath_sdk_invalid",
  "oaath_review_unavailable",
  "oaath_review_changed",
  "oaath_session_validation_failed",
  "oaath_sender_incompatible",
] as const;

export type CliErrorCode =
  | "fleet_baseline_read_failed"
  | "fleet_baseline_json_invalid"
  | "fleet_baseline_too_large"
  | "invalid_arguments"
  | "manifest_read_failed"
  | "plan_read_failed"
  | "plan_json_invalid"
  | "plan_artifact_invalid"
  | "unsupported_plan_artifact_version"
  | "plan_output_exists"
  | "plan_write_failed"
  | "signer_unavailable"
  | "signer_invalid"
  | "execution_review_mismatch"
  | "oaath_adapter_unavailable"
  | "oaath_client_load_failed"
  | "oaath_client_factory_invalid"
  | "oaath_client_open_failed"
  | "oaath_client_invalid"
  | "oaath_plan_has_no_calls"
  | "oaath_permission_failed"
  | "oaath_permission_unavailable"
  | "oaath_cleanup_failed"
  | (typeof OAATH_AUTHORIZATION_ERROR_CODES)[number]
  | "internal";

export class CliError extends Error {
  readonly code: CliErrorCode;

  constructor(code: CliErrorCode, message: string) {
    super(message);
    this.name = "CliError";
    this.code = code;
  }
}
