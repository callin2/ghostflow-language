//! Native verification for `GhostFlow/portable-package-v1` transport bytes.
//!
//! This crate deliberately verifies the package boundary before a target loader
//! sees GFB1 bytes. It does not replace the compiler-owned source-trace
//! semantic verifier that the trusted package builder runs before signing.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fmt;
mod predicate_projection;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use ed25519_dalek::{Signature, Verifier as _, VerifyingKey};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest as _, Sha256};

pub const PACKAGE_FORMAT: &str = "GhostFlow/portable-package-v1";
pub const PAYLOAD_FORMAT: &str = "GhostFlow/portable-payload-v1";
pub const SOURCE_FORMAT: &str = "GhostFlow/source-document-v1";
pub const SOURCE_MAP_FORMAT: &str = "GhostFlow/source-map-v1";
pub const SOURCE_MEDIA_TYPE: &str = "text/markdown; profile=ghostflow-literate";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ErrorCode {
    InvalidTransport,
    PackageTooLarge,
    InvalidSchema,
    UnknownOrMissingField,
    SignatureCount,
    UnsupportedPackageFormat,
    UnsupportedPayloadFormat,
    InvalidCanonicalJson,
    NoncanonicalJson,
    InvalidIdentity,
    InvalidVerifierOptions,
    InvalidDigest,
    DigestMismatch,
    InvalidTrustStore,
    SigningKeyRevoked,
    UntrustedSignature,
    UnsupportedSignatureAlgorithm,
    DuplicateSignature,
    InvalidBase64,
    ArtifactTooLarge,
    NoncanonicalSource,
    SourceDigestMismatch,
    BytecodeDigestMismatch,
    ManifestDigestMismatch,
    SourceMapDigestMismatch,
    InvalidBytecodeFormat,
    UnsupportedBytecodeVersion,
    BytecodeVersionMismatch,
    CompilerRevisionMismatch,
    UnsupportedRuntimeSemantics,
    UnsupportedRuntimeFeature,
    UnsupportedRuntimeAbi,
    BindingRevisionMismatch,
    UnsupportedManifestFormat,
    InvalidCapabilities,
    DuplicateCapability,
    NoncanonicalCapabilities,
    MissingCapability,
    ManifestMismatch,
    CapabilityManifestMismatch,
    UnsupportedSourceMapFormat,
    SourceMapMismatch,
    InvalidUtf8,
    BytecodeRejected,
}

impl ErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InvalidTransport => "invalid-transport",
            Self::PackageTooLarge => "package-too-large",
            Self::InvalidSchema => "invalid-schema",
            Self::UnknownOrMissingField => "unknown-or-missing-field",
            Self::SignatureCount => "signature-count",
            Self::UnsupportedPackageFormat => "unsupported-package-format",
            Self::UnsupportedPayloadFormat => "unsupported-payload-format",
            Self::InvalidCanonicalJson => "invalid-canonical-json",
            Self::NoncanonicalJson => "noncanonical-json",
            Self::InvalidIdentity => "invalid-identity",
            Self::InvalidVerifierOptions => "invalid-verifier-options",
            Self::InvalidDigest => "invalid-digest",
            Self::DigestMismatch => "digest-mismatch",
            Self::InvalidTrustStore => "invalid-trust-store",
            Self::SigningKeyRevoked => "signing-key-revoked",
            Self::UntrustedSignature => "untrusted-signature",
            Self::UnsupportedSignatureAlgorithm => "unsupported-signature-algorithm",
            Self::DuplicateSignature => "duplicate-signature",
            Self::InvalidBase64 => "invalid-base64",
            Self::ArtifactTooLarge => "artifact-too-large",
            Self::NoncanonicalSource => "noncanonical-source",
            Self::SourceDigestMismatch => "source-digest-mismatch",
            Self::BytecodeDigestMismatch => "bytecode-digest-mismatch",
            Self::ManifestDigestMismatch => "manifest-digest-mismatch",
            Self::SourceMapDigestMismatch => "source-map-digest-mismatch",
            Self::InvalidBytecodeFormat => "invalid-bytecode-format",
            Self::UnsupportedBytecodeVersion => "unsupported-bytecode-version",
            Self::BytecodeVersionMismatch => "bytecode-version-mismatch",
            Self::CompilerRevisionMismatch => "compiler-revision-mismatch",
            Self::UnsupportedRuntimeSemantics => "unsupported-runtime-semantics",
            Self::UnsupportedRuntimeFeature => "unsupported-runtime-feature",
            Self::UnsupportedRuntimeAbi => "unsupported-runtime-abi",
            Self::BindingRevisionMismatch => "binding-revision-mismatch",
            Self::UnsupportedManifestFormat => "unsupported-manifest-format",
            Self::InvalidCapabilities => "invalid-capabilities",
            Self::DuplicateCapability => "duplicate-capability",
            Self::NoncanonicalCapabilities => "noncanonical-capabilities",
            Self::MissingCapability => "missing-capability",
            Self::ManifestMismatch => "manifest-mismatch",
            Self::CapabilityManifestMismatch => "capability-manifest-mismatch",
            Self::UnsupportedSourceMapFormat => "unsupported-source-map-format",
            Self::SourceMapMismatch => "source-map-mismatch",
            Self::InvalidUtf8 => "invalid-utf8",
            Self::BytecodeRejected => "bytecode-rejected",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PortablePackageError {
    pub code: ErrorCode,
    pub message: String,
}

impl fmt::Display for PortablePackageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for PortablePackageError {}

pub type Result<T> = std::result::Result<T, PortablePackageError>;

fn fail<T>(code: ErrorCode, message: impl Into<String>) -> Result<T> {
    Err(PortablePackageError {
        code,
        message: message.into(),
    })
}

#[derive(Clone, Copy, Debug)]
pub struct VerifierLimits {
    pub max_transport_bytes: usize,
    pub max_signed_payload_bytes: usize,
    pub max_artifact_bytes: usize,
    pub max_signatures: usize,
    pub max_capabilities: usize,
    pub max_json_depth: usize,
}

impl Default for VerifierLimits {
    fn default() -> Self {
        Self {
            // Four 1 MiB artifacts encoded as base64 plus envelope overhead.
            max_transport_bytes: 6 * 1024 * 1024,
            max_signed_payload_bytes: 4 * 1024 * 1024,
            max_artifact_bytes: 1024 * 1024,
            max_signatures: 8,
            max_capabilities: 256,
            max_json_depth: 64,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub struct Capability {
    pub kind: String,
    pub name: String,
    pub value_type: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PackageIdentity {
    pub compiler_revision: String,
    pub runtime_semantics: String,
    pub runtime_abi: String,
    pub required_capabilities: Vec<Capability>,
    pub binding_revision: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TrustedKey {
    pub key_id: String,
    pub public_key: [u8; 32],
}

pub struct TargetLoaderContext<'a> {
    pub manifest: &'a Value,
    pub source_map: &'a Value,
    pub identity: &'a PackageIdentity,
}

/// The target must return `Ok(true)` only after its native GFB1 loader accepts
/// the bytes. Returning false or an error prevents bytecode exposure.
pub trait TargetLoader {
    fn accept(
        &self,
        bytecode: &[u8],
        context: &TargetLoaderContext<'_>,
    ) -> std::result::Result<bool, String>;
}

impl<F> TargetLoader for F
where
    F: Fn(&[u8], &TargetLoaderContext<'_>) -> std::result::Result<bool, String>,
{
    fn accept(
        &self,
        bytecode: &[u8],
        context: &TargetLoaderContext<'_>,
    ) -> std::result::Result<bool, String> {
        self(bytecode, context)
    }
}

/// Publisher authentication is strict unless a development host explicitly opts out.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum SignaturePolicy {
    #[default]
    Enforce,
    DevelopmentBypass,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SignatureAuthentication {
    Authenticated,
    DevelopmentBypass,
}

pub struct VerificationProfile<'a> {
    pub trusted_keys: &'a [TrustedKey],
    pub revoked_key_ids: &'a [String],
    pub expected_compiler_revision: &'a str,
    pub supported_runtime_semantics: &'a [String],
    pub supported_runtime_features: &'a [String],
    pub supported_runtime_abis: &'a [String],
    pub supported_manifest_formats: &'a [String],
    pub available_capabilities: &'a [Capability],
    pub expected_binding_revision: &'a str,
    pub target_loader: &'a dyn TargetLoader,
    pub limits: VerifierLimits,
}

#[derive(Clone, Debug)]
pub struct VerifiedSource {
    pub filename: String,
    pub text: String,
    pub sha256: String,
}

#[derive(Clone, Debug)]
pub struct VerifiedPackage {
    pub package_format: &'static str,
    pub payload_sha256: String,
    pub accepted_key_ids: Vec<String>,
    pub signature_authentication: SignatureAuthentication,
    pub source: VerifiedSource,
    pub manifest: Value,
    pub source_map: Value,
    pub identity: PackageIdentity,
    bytecode: Vec<u8>,
    bytecode_sha256: String,
}

impl VerifiedPackage {
    pub fn bytecode_sha256(&self) -> &str {
        &self.bytecode_sha256
    }
    pub fn bytecode_len(&self) -> usize {
        self.bytecode.len()
    }
    /// Transfer the original verified artifact, including any outer wrapper.
    pub fn into_bytecode(self) -> Vec<u8> {
        self.bytecode
    }
    pub fn bytecode_copy(&self) -> Vec<u8> {
        self.bytecode.clone()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    format: String,
    payload: Value,
    #[serde(rename = "payloadSha256")]
    payload_sha256: String,
    signatures: Vec<SignatureWire>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SignatureWire {
    algorithm: String,
    #[serde(rename = "keyId")]
    key_id: String,
    #[serde(rename = "signatureBase64")]
    signature_base64: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PayloadWire {
    format: String,
    source: SourceWire,
    bytecode: BytecodeWire,
    manifest: JsonArtifactWire,
    #[serde(rename = "sourceMap")]
    source_map: JsonArtifactWire,
    identity: IdentityWire,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SourceWire {
    format: String,
    kind: String,
    filename: String,
    #[serde(rename = "mediaType")]
    media_type: String,
    sha256: String,
    #[serde(rename = "contentBase64")]
    content_base64: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BytecodeWire {
    format: String,
    version: String,
    sha256: String,
    #[serde(rename = "contentBase64")]
    content_base64: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct JsonArtifactWire {
    format: String,
    sha256: String,
    #[serde(rename = "contentBase64")]
    content_base64: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IdentityWire {
    compiler_revision: String,
    runtime_semantics: String,
    runtime_abi: String,
    required_capabilities: Vec<CapabilityWire>,
    binding_revision: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CapabilityWire {
    kind: String,
    name: String,
    #[serde(rename = "type")]
    value_type: String,
}

fn parse_wire<T: for<'a> Deserialize<'a>>(value: Value, label: &str) -> Result<T> {
    serde_json::from_value(value).map_err(|error| PortablePackageError {
        code: if error.to_string().contains("unknown field")
            || error.to_string().contains("missing field")
        {
            ErrorCode::UnknownOrMissingField
        } else {
            ErrorCode::InvalidSchema
        },
        message: format!("{label}: {error}"),
    })
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut text = String::with_capacity(64);
    for byte in digest {
        use fmt::Write as _;
        let _ = write!(&mut text, "{byte:02x}");
    }
    text
}

fn valid_identifier(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 || !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes.iter().all(|byte| {
        byte.is_ascii_alphanumeric() || matches!(*byte, b'.' | b'_' | b':' | b'/' | b'+' | b'-')
    })
}

fn require_identifier(value: &str, label: &str) -> Result<()> {
    if valid_identifier(value) {
        Ok(())
    } else {
        fail(
            ErrorCode::InvalidIdentity,
            format!("{label} must be a bounded identifier"),
        )
    }
}

fn require_digest(value: &str, label: &str) -> Result<()> {
    if value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    {
        Ok(())
    } else {
        fail(
            ErrorCode::InvalidDigest,
            format!("{label} must be a lowercase SHA-256 digest"),
        )
    }
}

fn require_source_filename(value: &str, label: &str) -> Result<()> {
    let utf16_len = value.encode_utf16().count();
    if (10..=256).contains(&utf16_len) && !value.contains('\0') && value.ends_with(".ghost.md") {
        Ok(())
    } else {
        fail(
            ErrorCode::NoncanonicalSource,
            format!("{label} must be a bounded .ghost.md filename"),
        )
    }
}

fn require_ghost_name(value: &str, label: &str) -> Result<()> {
    let bytes = value.as_bytes();
    if !bytes.is_empty()
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
    {
        Ok(())
    } else {
        fail(
            ErrorCode::ManifestMismatch,
            format!("{label} must be a GhostFlow name"),
        )
    }
}

fn normalize_capabilities(
    value: Vec<CapabilityWire>,
    label: &str,
    require_sorted: bool,
    limits: VerifierLimits,
) -> Result<Vec<Capability>> {
    if value.len() > limits.max_capabilities {
        return fail(
            ErrorCode::InvalidCapabilities,
            format!("{label} has too many capabilities"),
        );
    }
    let original = value
        .into_iter()
        .enumerate()
        .map(|(index, capability)| {
            require_identifier(&capability.kind, &format!("{label}[{index}].kind"))?;
            require_identifier(&capability.name, &format!("{label}[{index}].name"))?;
            if !matches!(capability.value_type.as_str(), "bool" | "number" | "int") {
                return fail(
                    ErrorCode::InvalidCapabilities,
                    format!("{label}[{index}].type must be bool, number or int"),
                );
            }
            Ok(Capability {
                kind: capability.kind,
                name: capability.name,
                value_type: capability.value_type,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    let mut sorted = original.clone();
    sorted.sort();
    if sorted.windows(2).any(|pair| pair[0] == pair[1]) {
        return fail(
            ErrorCode::DuplicateCapability,
            format!("{label} contains a duplicate capability"),
        );
    }
    if require_sorted && sorted != original {
        return fail(
            ErrorCode::NoncanonicalCapabilities,
            format!("{label} must be sorted by kind, name and type"),
        );
    }
    Ok(sorted)
}

fn canonical_json(value: &Value, limits: VerifierLimits) -> Result<Vec<u8>> {
    let mut output = Vec::new();
    write_canonical_json(value, &mut output, 0, limits)?;
    Ok(output)
}

fn write_canonical_json(
    value: &Value,
    output: &mut Vec<u8>,
    depth: usize,
    limits: VerifierLimits,
) -> Result<()> {
    if depth > limits.max_json_depth {
        return fail(
            ErrorCode::InvalidCanonicalJson,
            "canonical JSON nesting exceeds the configured limit",
        );
    }
    match value {
        Value::Null => output.extend_from_slice(b"null"),
        Value::Bool(true) => output.extend_from_slice(b"true"),
        Value::Bool(false) => output.extend_from_slice(b"false"),
        Value::String(text) => output.extend_from_slice(
            serde_json::to_string(text)
                .map_err(|_| PortablePackageError {
                    code: ErrorCode::InvalidCanonicalJson,
                    message: "cannot encode JSON string".into(),
                })?
                .as_bytes(),
        ),
        Value::Number(number) => {
            if let Some(integer) = number.as_i64() {
                if integer.unsigned_abs() > 9_007_199_254_740_991 {
                    return fail(
                        ErrorCode::InvalidCanonicalJson,
                        "canonical JSON rejects integers outside JavaScript's safe range",
                    );
                }
            } else if let Some(integer) = number.as_u64() {
                if integer > 9_007_199_254_740_991 {
                    return fail(
                        ErrorCode::InvalidCanonicalJson,
                        "canonical JSON rejects integers outside JavaScript's safe range",
                    );
                }
            } else if let Some(float) = number.as_f64() {
                if !float.is_finite()
                    || (float.fract() == 0.0 && float.abs() > 9_007_199_254_740_991.0)
                {
                    return fail(
                        ErrorCode::InvalidCanonicalJson,
                        "canonical JSON number is not representable by JavaScript",
                    );
                }
            }
            if let Some(float) = number
                .as_f64()
                .filter(|_| !number.is_i64() && !number.is_u64())
            {
                let mut buffer = ryu_js::Buffer::new();
                output.extend_from_slice(buffer.format_finite(float).as_bytes());
            } else {
                output.extend_from_slice(number.to_string().as_bytes());
            }
        }
        Value::Array(items) => {
            output.push(b'[');
            for (index, item) in items.iter().enumerate() {
                if index != 0 {
                    output.push(b',');
                }
                write_canonical_json(item, output, depth + 1, limits)?;
            }
            output.push(b']');
        }
        Value::Object(object) => {
            let mut keys = object.keys().collect::<Vec<_>>();
            keys.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
            output.push(b'{');
            for (index, key) in keys.into_iter().enumerate() {
                if index != 0 {
                    output.push(b',');
                }
                output.extend_from_slice(
                    serde_json::to_string(key)
                        .map_err(|_| PortablePackageError {
                            code: ErrorCode::InvalidCanonicalJson,
                            message: "cannot encode JSON key".into(),
                        })?
                        .as_bytes(),
                );
                output.push(b':');
                write_canonical_json(&object[key], output, depth + 1, limits)?;
            }
            output.push(b'}');
        }
    }
    Ok(())
}

fn parse_canonical_transport(bytes: &[u8], limits: VerifierLimits) -> Result<Value> {
    if bytes.len() > limits.max_transport_bytes {
        return fail(
            ErrorCode::PackageTooLarge,
            "portable package transport exceeds the configured limit",
        );
    }
    if bytes.is_empty() || !bytes.ends_with(b"\n") || bytes[..bytes.len() - 1].ends_with(b"\n") {
        return fail(
            ErrorCode::InvalidTransport,
            "portable package transport must end in exactly one newline",
        );
    }
    let json =
        std::str::from_utf8(&bytes[..bytes.len() - 1]).map_err(|_| PortablePackageError {
            code: ErrorCode::InvalidUtf8,
            message: "portable package transport is not UTF-8".into(),
        })?;
    let value: Value =
        serde_json::from_slice(json.as_bytes()).map_err(|error| PortablePackageError {
            code: ErrorCode::InvalidTransport,
            message: format!("portable package JSON is invalid: {error}"),
        })?;
    if canonical_json(&value, limits)? != bytes[..bytes.len() - 1] {
        return fail(
            ErrorCode::NoncanonicalJson,
            "portable package transport must use canonical JSON bytes",
        );
    }
    Ok(value)
}

fn decode_base64(value: &str, label: &str, maximum: usize) -> Result<Vec<u8>> {
    let maximum_encoded_len = maximum.saturating_add(2) / 3 * 4;
    if value.len() > maximum_encoded_len {
        return fail(
            ErrorCode::ArtifactTooLarge,
            format!("{label} exceeds the configured byte limit"),
        );
    }
    let bytes = BASE64.decode(value).map_err(|_| PortablePackageError {
        code: ErrorCode::InvalidBase64,
        message: format!("{label} must be canonical base64"),
    })?;
    if bytes.len() > maximum {
        return fail(
            ErrorCode::ArtifactTooLarge,
            format!("{label} exceeds the configured byte limit"),
        );
    }
    if BASE64.encode(&bytes) != value {
        return fail(
            ErrorCode::InvalidBase64,
            format!("{label} must use canonical base64 padding"),
        );
    }
    Ok(bytes)
}

fn validate_gfb1(bytes: &[u8]) -> Result<u16> {
    if bytes.len() < 6 || &bytes[..4] != b"GFB1" {
        return fail(ErrorCode::InvalidBytecodeFormat, "bytecode is not GFB1");
    }
    let version = u16::from_le_bytes([bytes[4], bytes[5]]);
    if !matches!(version, 1..=4 | 11 | 16 | 18..=22 | 26..=30) {
        return fail(
            ErrorCode::UnsupportedBytecodeVersion,
            "unsupported GFB format version",
        );
    }
    if version != 29 {
        ghostflow_core::Module::load(bytes).map_err(|error| PortablePackageError {
            code: ErrorCode::BytecodeRejected,
            message: format!("native artifact validation failed: {error}"),
        })?;
    }
    Ok(version)
}

fn manifest_capability_type(value: &str, label: &str) -> Result<&'static str> {
    match value {
        "Bool" => Ok("bool"),
        "RestartReason" => Ok("number"),
        "Int" => Ok("int"),
        "Number" | "Percent" | "Duration" | "Date" | "TimeOfDay" | "DateTime" => Ok("number"),
        quantity if canonical_quantity_unit(quantity).is_some() => Ok("number"),
        _ => fail(
            ErrorCode::ManifestMismatch,
            format!("{label} is unsupported"),
        ),
    }
}

fn verify_lifecycle_manifest(manifest: &Value, module: &ghostflow_core::Module) -> Result<()> {
    match module.lifecycle() {
        Some(lifecycle) => {
            let expected = serde_json::json!({
                "format": "GhostFlow/lifecycle-v1",
                "restartReasonInput": lifecycle.restart_reason_input,
                "restartReasonMembers": lifecycle.restart_reason_members.iter().enumerate().map(|(value, name)| {
                    serde_json::json!({ "name": name, "value": value })
                }).collect::<Vec<_>>(),
                "restartEventInput": lifecycle.restart_event_input,
            });
            if manifest.get("lifecycle") != Some(&expected) {
                return fail(
                    ErrorCode::ManifestMismatch,
                    "manifest lifecycle metadata does not match GFB22",
                );
            }
        }
        None if manifest.get("lifecycle").is_some() => {
            return fail(
                ErrorCode::ManifestMismatch,
                "manifest lifecycle metadata has no GFB lifecycle descriptor",
            );
        }
        None => {}
    }
    Ok(())
}

/// Canonical storage unit for a GhostFlow quantity type, shared with package consumers.
pub fn canonical_quantity_unit(value: &str) -> Option<&'static str> {
    Some(match value {
        "Temperature" => "K",
        "TemperatureDelta" => "ΔK",
        "RelativeHumidity" => "ratio",
        "Pressure" => "Pa",
        "VaporPressureDeficit" => "PaVPD",
        "CO2Concentration" => "molar ratio",
        "FlowRate" => "m3/s",
        "Volume" => "m3",
        "Length" => "m",
        "Irradiance" => "W/m2",
        "PPFD" => "mol/m2/s",
        "Energy" => "J",
        "Power" => "W",
        "ElectricalCurrent" => "A",
        "Voltage" => "V",
        "Conductivity" => "S/m",
        "Acidity" => "pH",
        _ => return None,
    })
}

const OUTPUT_OBSERVATION_ROLES: [(&str, &str); 4] = [
    ("statusInput", "status"),
    ("healthInput", "health"),
    ("completionInput", "completion"),
    ("faultInput", "fault"),
];

fn verify_output_observation_descriptors(manifest: &Value) -> Result<HashSet<String>> {
    let mismatch = |message: &str| PortablePackageError {
        code: ErrorCode::ManifestMismatch,
        message: message.into(),
    };
    let unified = manifest["format"] == "GhostFlow/control-v30";
    let selected = manifest["format"].as_str() == Some("GhostFlow/control-v22")
        || unified && manifest.get("outputObservations").is_some();
    let mut rails = HashSet::new();
    for field in ["inputs", "outputs"] {
        for port in manifest[field].as_array().into_iter().flatten() {
            if port["name"]
                .as_str()
                .is_some_and(|name| name.starts_with("__gf_output_"))
            {
                return Err(mismatch("output observation rails cannot be public ports"));
            }
        }
    }
    if !selected {
        if manifest.get("outputObservations").is_some() {
            return Err(mismatch("output observations require control-v22"));
        }
        return Ok(rails);
    }
    let descriptors = manifest["outputObservations"]
        .as_array()
        .ok_or_else(|| mismatch("control-v22 requires outputObservations"))?;
    if descriptors.is_empty() || descriptors.len() > 32 {
        return Err(mismatch(
            "outputObservations must contain 1 to 32 descriptors",
        ));
    }
    for field in ["schedules", "configs"] {
        if !unified
            && !manifest[field]
                .as_array()
                .is_some_and(|values| values.is_empty())
        {
            return Err(mismatch(
                "output observations do not support schedules or configs",
            ));
        }
    }
    if manifest.get("adaptPolicy").is_some() || manifest.get("strategies").is_some() {
        return Err(mismatch(
            "output observations do not support adapt strategies",
        ));
    }
    let mut outputs = HashSet::new();
    for descriptor in descriptors {
        let descriptor = value_object(descriptor, "output observation")?;
        exact_keys(
            descriptor,
            &[
                "output",
                "statusInput",
                "healthInput",
                "completionInput",
                "faultInput",
            ],
            "output observation",
            ErrorCode::ManifestMismatch,
        )?;
        let output = descriptor["output"]
            .as_str()
            .ok_or_else(|| mismatch("output observation output must be a name"))?;
        require_ghost_name(output, "output observation output")?;
        if output.len() > 96
            || output.starts_with("__gf_")
            || !outputs.insert(output)
            || !manifest["outputs"].as_array().is_some_and(|ports| {
                ports.iter().any(|port| {
                    port["name"].as_str() == Some(output) && port["type"].as_str() == Some("Bool")
                })
            })
        {
            return Err(mismatch(
                "output observations require unique bounded declared Bool outputs",
            ));
        }
        for (key, role) in OUTPUT_OBSERVATION_ROLES {
            let expected = format!("__gf_output_{output}_{role}");
            if descriptor[key].as_str() != Some(expected.as_str()) || !rails.insert(expected) {
                return Err(mismatch(
                    "output observation has a mismatched or duplicate private rail",
                ));
            }
        }
    }
    Ok(rails)
}

fn verify_monitoring_plan(manifest: &Value) -> Result<()> {
    let Some(plan) = manifest.get("monitoring") else {
        return Ok(());
    };
    let mismatch = |message: &str| PortablePackageError {
        code: ErrorCode::ManifestMismatch,
        message: message.into(),
    };
    let plan = value_object(plan, "monitoring")?;
    exact_keys(
        plan,
        &["schema", "patterns"],
        "monitoring",
        ErrorCode::ManifestMismatch,
    )?;
    if plan["schema"].as_str() != Some("GhostFlow/monitoring-plan-v1") {
        return Err(mismatch("monitoring.schema is unsupported"));
    }
    let patterns = plan["patterns"]
        .as_array()
        .ok_or_else(|| mismatch("monitoring.patterns must be an array"))?;
    if patterns.is_empty() || patterns.len() > 32 {
        return Err(mismatch("monitoring.patterns must contain 1 to 32 entries"));
    }
    let mut outputs = HashSet::new();
    let duration_key = |entry: &serde_json::Map<String, Value>| {
        if entry.contains_key("configName") {
            "configName"
        } else {
            "durationMs"
        }
    };
    let valid_duration = |entry: &serde_json::Map<String, Value>| {
        if duration_key(entry) == "configName" {
            entry["configName"].as_str().is_some_and(|name| {
                manifest["configs"].as_array().is_some_and(|configs| {
                    configs.iter().any(|config| {
                        config["name"].as_str() == Some(name)
                            && config["type"].as_str() == Some("Duration")
                            && config["settings"].is_object()
                    })
                })
            })
        } else {
            entry
                .get("durationMs")
                .and_then(Value::as_u64)
                .is_some_and(|ms| (1..=9_007_199_254_740_991).contains(&ms))
        }
    };
    for (index, value) in patterns.iter().enumerate() {
        let label = format!("monitoring.patterns[{index}]");
        let pattern = value_object(value, &label)?;
        let configured = pattern["kind"].as_str() == Some("configured-timed-output");
        let limit_key = duration_key(pattern);
        if configured && pattern.contains_key("cycle") && pattern.contains_key("sequence") {
            return Err(mismatch(
                "monitoring configured pattern cannot contain both cycle and sequence",
            ));
        }
        let mut keys = vec!["kind", "outputName", "stateName", "timerId"];
        if configured {
            keys.extend([limit_key, "activeValue"]);
            keys.extend(
                ["cycle", "sequence"]
                    .into_iter()
                    .filter(|key| pattern.contains_key(*key)),
            );
        } else {
            keys.extend(["durationMs", "scheduleId"]);
            if pattern.contains_key("startCondition") {
                keys.push("startCondition");
            }
        }
        exact_keys(pattern, &keys, &label, ErrorCode::ManifestMismatch)?;
        if !configured && pattern["kind"].as_str() != Some("scheduled-timed-latch") {
            return Err(mismatch("monitoring pattern kind is unsupported"));
        }
        if pattern
            .get("startCondition")
            .is_some_and(|value| !matches!(value.as_str(), Some("schedule-only" | "conditional")))
        {
            return Err(mismatch("monitoring startCondition is unsupported"));
        }
        let name = |key: &str| -> Result<&str> {
            let value = pattern[key]
                .as_str()
                .ok_or_else(|| mismatch("monitoring pattern names must be strings"))?;
            require_ghost_name(value, &format!("{label}.{key}"))?;
            if value.len() > 96 || value.starts_with("__gf_") {
                return Err(mismatch("monitoring pattern name is invalid"));
            }
            Ok(value)
        };
        let output = name("outputName")?;
        let state = name("stateName")?;
        let timer = name("timerId")?;
        if configured {
            if !(pattern["activeValue"] == true
                || pattern["activeValue"]
                    .as_u64()
                    .is_some_and(|value| value <= u64::from(u32::MAX)))
            {
                return Err(mismatch(
                    "configured monitoring activeValue must be true or an unsigned 32-bit integer",
                ));
            }
            if !valid_duration(pattern) {
                return Err(mismatch("configured monitoring requires a positive duration or declared Duration setting"));
            }
            if !outputs.insert(output)
                || !manifest["outputs"].as_array().is_some_and(|ports| {
                    ports.iter().any(|port| {
                        port["name"].as_str() == Some(output)
                            && port["type"].as_str() == Some("Bool")
                    })
                })
                || !manifest["timers"].as_array().is_some_and(|timers| {
                    timers.iter().any(|candidate| {
                        candidate["name"].as_str() == Some(timer)
                            && candidate["state"].as_str() == Some(state)
                    })
                })
            {
                return Err(mismatch(
                    "configured monitoring pattern does not match output and elapsed timer",
                ));
            }
            if let Some(stages) = pattern.get("cycle").or_else(|| pattern.get("sequence")) {
                let stages = stages
                    .as_array()
                    .filter(|items| (2..=8).contains(&items.len()))
                    .ok_or_else(|| mismatch("monitoring requires 2 to 8 stages"))?;
                let mut values = HashSet::new();
                let mut active = false;
                for stage in stages {
                    let stage = value_object(stage, "monitoring stage")?;
                    exact_keys(
                        stage,
                        &["value", duration_key(stage)],
                        "monitoring stage",
                        ErrorCode::ManifestMismatch,
                    )?;
                    let value = &stage["value"];
                    let id = if pattern["activeValue"].is_boolean() {
                        value.as_bool().map(u64::from)
                    } else {
                        value.as_u64().filter(|id| *id <= u64::from(u32::MAX))
                    };
                    if !id.is_some_and(|id| values.insert(id)) || !valid_duration(stage) {
                        return Err(mismatch("monitoring stages contain an invalid stage"));
                    }
                    active |= value == &pattern["activeValue"]
                        && stage.get(limit_key) == pattern.get(limit_key);
                }
                if !active {
                    return Err(mismatch(
                        "monitoring stages do not include the active stage",
                    ));
                }
            }
            continue;
        }
        let schedule = name("scheduleId")?;
        pattern["durationMs"]
            .as_u64()
            .filter(|duration| *duration > 0 && *duration <= 9_007_199_254_740_991)
            .ok_or_else(|| mismatch("monitoring durationMs must be a positive safe integer"))?;
        if !outputs.insert(output)
            || !manifest["outputs"].as_array().is_some_and(|ports| {
                ports.iter().any(|port| {
                    port["name"].as_str() == Some(output) && port["type"].as_str() == Some("Bool")
                })
            })
        {
            return Err(mismatch("monitoring requires unique declared Bool outputs"));
        }
        if !manifest["timers"].as_array().is_some_and(|timers| {
            timers.iter().any(|candidate| {
                candidate["name"].as_str() == Some(timer)
                    && candidate["state"].as_str() == Some(state)
            })
        }) {
            return Err(mismatch(
                "monitoring timer must belong to its declared state",
            ));
        }
        if !manifest["schedules"].as_array().is_some_and(|schedules| {
            schedules
                .iter()
                .any(|candidate| candidate["name"].as_str() == Some(schedule))
        }) {
            return Err(mismatch("monitoring schedule must be declared"));
        }
    }
    Ok(())
}

fn verify_output_observation_bindings(
    manifest: &Value,
    module: &ghostflow_core::Module,
    runtime_abi: &str,
) -> Result<()> {
    let rails = verify_output_observation_descriptors(manifest)?;
    let selected = manifest["format"].as_str() == Some("GhostFlow/control-v22");
    if selected
        && (!matches!(module.bytecode_format_version(), 1..=4)
            || runtime_abi != "GhostFlow/framed-scan-abi-v1")
    {
        return fail(
            ErrorCode::ManifestMismatch,
            "control-v22 requires the scalar framed runtime profile",
        );
    }
    let mut found = HashSet::new();
    for (name, value_type) in module.input_fields() {
        if name.starts_with("__gf_output_") {
            if value_type != ghostflow_core::Type::Number || !rails.contains(name) {
                return fail(
                    ErrorCode::ManifestMismatch,
                    "bytecode has an undeclared or mistyped output observation rail",
                );
            }
            found.insert(name.to_owned());
        }
    }
    if found != rails
        || module
            .state_fields()
            .any(|(name, _, _)| name.starts_with("__gf_output_"))
        || module
            .output_fields()
            .any(|(name, _)| name.starts_with("__gf_output_"))
    {
        return fail(
            ErrorCode::ManifestMismatch,
            "bytecode output observation bindings do not match the manifest",
        );
    }
    for descriptor in manifest["outputObservations"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let output = descriptor["output"].as_str().unwrap();
        if !module.output_fields().any(|(name, _)| name == output)
            || module
                .output_fields()
                .any(|(name, ty)| name == output && ty != ghostflow_core::Type::Bool)
        {
            return fail(
                ErrorCode::ManifestMismatch,
                "observed Bool output is missing from bytecode",
            );
        }
    }
    Ok(())
}

fn manifest_canonical_unit(descriptor: &serde_json::Map<String, Value>, label: &str) -> Result<()> {
    let expected = descriptor
        .get("type")
        .and_then(Value::as_str)
        .and_then(canonical_quantity_unit);
    if let Some(expected) = expected {
        if descriptor.get("canonicalUnit").and_then(Value::as_str) != Some(expected) {
            return fail(
                ErrorCode::ManifestMismatch,
                format!("{label}.canonicalUnit must be {expected}"),
            );
        }
    } else if descriptor.contains_key("canonicalUnit") {
        return fail(
            ErrorCode::ManifestMismatch,
            format!("{label}.canonicalUnit is forbidden for non-quantity types"),
        );
    }
    Ok(())
}

fn value_object<'a>(value: &'a Value, label: &str) -> Result<&'a serde_json::Map<String, Value>> {
    value.as_object().ok_or_else(|| PortablePackageError {
        code: ErrorCode::ManifestMismatch,
        message: format!("{label} must be an object"),
    })
}

fn exact_keys(
    object: &serde_json::Map<String, Value>,
    expected: &[&str],
    label: &str,
    code: ErrorCode,
) -> Result<()> {
    let actual = object.keys().cloned().collect::<BTreeSet<_>>();
    let wanted = expected
        .iter()
        .map(|key| (*key).to_owned())
        .collect::<BTreeSet<_>>();
    if actual != wanted {
        return fail(
            code,
            format!("{label} must contain exactly: {}", expected.join(", ")),
        );
    }
    Ok(())
}

const DEBOUNCE_ROLES: [(&str, &str); 5] = [
    ("stable", "stable"),
    ("candidate", "candidate"),
    ("candidateActive", "candidate_active"),
    ("candidateSince", "candidate_since"),
    ("lastSourceTag", "last_source_tag"),
];
const DEBOUNCE_SOURCE_ROLES: [(&str, &str); 2] =
    [("lastEpoch", "source_epoch"), ("lastId", "source_id")];
const HOLD_LAST_ROLES: [(&str, &str); 11] = [
    ("available", "available"),
    ("value", "value"),
    ("heldSourceTag", "held_source_tag"),
    ("heldEpoch", "held_epoch"),
    ("heldId", "held_id"),
    ("heldTimestamp", "held_timestamp"),
    ("held", "held"),
    ("age", "age"),
    ("maskedFaultPresent", "masked_fault_present"),
    ("maskedFaultCode", "masked_fault_code"),
    ("maskedFaultOrigin", "masked_fault_origin"),
];
const SAMPLE_INPUTS: [(&str, &str); 4] = [
    ("samplePresentInput", "present"),
    ("sampleEpochInput", "epoch"),
    ("sampleIdInput", "id"),
    ("sampleTimestampInput", "timestamp"),
];

fn fault_members(name: &str) -> Option<&'static [&'static str]> {
    match name {
        "SensorFault" => Some(&["Disconnected", "Stale", "Invalid", "NotReady"]),
        "ClockFault" => Some(&["ClockUnknown", "ZoneUnsupported"]),
        "CalendarFault" => Some(&[
            "ClockUnknown",
            "CalendarMissing",
            "CalendarOutOfRange",
            "ZoneUnsupported",
        ]),
        "TemporalContextFault" => Some(&[
            "ClockUnknown",
            "LocationUnknown",
            "EventUnavailable",
            "PredictionMissing",
            "PredictionStale",
            "ZoneUnsupported",
        ]),
        _ => None,
    }
}

fn window_payload_type(descriptor: &Value) -> Result<ghostflow_core::Type> {
    use ghostflow_core::Type;
    let operation = descriptor["operation"].as_str().unwrap_or("");
    let payload = descriptor["payloadType"].as_str().unwrap_or("");
    let valid = match operation {
        "rate" => payload
            .strip_prefix("Rate<")
            .and_then(|value| value.strip_suffix('>'))
            .is_some_and(|quantity| {
                matches!(
                    quantity,
                    "Temperature"
                        | "TemperatureDelta"
                        | "Pressure"
                        | "VaporPressureDeficit"
                        | "FlowRate"
                        | "Volume"
                        | "Length"
                        | "Irradiance"
                        | "PPFD"
                        | "Energy"
                        | "Power"
                        | "ElectricalCurrent"
                        | "Voltage"
                        | "Conductivity"
                )
            }),
        "average" => {
            matches!(payload, "Number" | "Percent") || canonical_quantity_unit(payload).is_some()
        }
        "min" | "max" => {
            matches!(payload, "Int" | "Number" | "Percent")
                || canonical_quantity_unit(payload).is_some()
        }
        _ => false,
    };
    if !valid {
        return fail(
            ErrorCode::ManifestMismatch,
            "window operation/payload type is unsupported",
        );
    }
    Ok(if payload == "Int" {
        Type::Int
    } else {
        Type::Number
    })
}

fn verify_window_descriptor<'a>(
    signal: &'a Value,
    slot: usize,
    roots: &mut HashMap<&'a str, Option<u64>>,
    tags: &mut HashMap<u64, &'a str>,
) -> Result<()> {
    let descriptor = value_object(signal, "window signal")?;
    let mut fields = vec![
        "kind",
        "name",
        "site",
        "slot",
        "operation",
        "payloadType",
        "errorType",
        "quality",
        "overMs",
        "maxAgeMs",
        "clockInput",
        "timeEpochInput",
        "sources",
    ];
    if descriptor.contains_key("upstreamWindows") {
        fields.push("upstreamWindows");
    }
    exact_keys(
        descriptor,
        &fields,
        "window signal",
        ErrorCode::ManifestMismatch,
    )?;
    window_payload_type(signal)?;
    if descriptor["slot"].as_u64() != Some(slot as u64)
        || !descriptor["site"]
            .as_u64()
            .is_some_and(|value| value > 0 && value <= u32::MAX as u64)
        || descriptor["errorType"].as_str() != Some("SensorFault")
        || descriptor["quality"].as_str() != Some("measured")
        || descriptor["clockInput"].as_str() != Some("__gf_now_ms")
        || descriptor["timeEpochInput"].as_str() != Some("__gf_time_epoch")
    {
        return fail(
            ErrorCode::ManifestMismatch,
            "window slot/site/evidence/clock descriptor is invalid",
        );
    }
    for field in ["overMs", "maxAgeMs"] {
        if !descriptor[field]
            .as_u64()
            .is_some_and(|value| value > 0 && value <= 9_007_199_254_740_991)
        {
            return fail(
                ErrorCode::ManifestMismatch,
                "window duration must be an exact positive safe integer",
            );
        }
    }
    if let Some(dependencies) = descriptor.get("upstreamWindows") {
        let dependencies = dependencies
            .as_array()
            .filter(|entries| !entries.is_empty() && entries.len() <= slot)
            .ok_or_else(|| PortablePackageError {
                code: ErrorCode::ManifestMismatch,
                message: "window evidence dependencies must be a non-empty prior-window list"
                    .into(),
            })?;
        let mut previous = None;
        for dependency in dependencies {
            let dependency = value_object(dependency, "window evidence dependency")?;
            exact_keys(
                dependency,
                &["name", "site", "slot"],
                "window evidence dependency",
                ErrorCode::ManifestMismatch,
            )?;
            let position = dependency["slot"].as_u64();
            if !position.is_some_and(|position| {
                position < slot as u64 && previous.is_none_or(|prior| position > prior)
            }) || !dependency["site"]
                .as_u64()
                .is_some_and(|site| site > 0 && site <= u32::MAX as u64)
                || !dependency["name"]
                    .as_str()
                    .is_some_and(|name| !name.is_empty())
            {
                return fail(
                    ErrorCode::ManifestMismatch,
                    "invalid window evidence dependency",
                );
            }
            previous = position;
        }
    }
    let sources = descriptor["sources"]
        .as_array()
        .filter(|sources| !sources.is_empty() && sources.len() <= 128)
        .ok_or_else(|| PortablePackageError {
            code: ErrorCode::ManifestMismatch,
            message: "window sources must be a bounded non-empty array".into(),
        })?;
    let mut previous_tag = 0;
    let mut names = HashSet::new();
    for source in sources {
        let source = value_object(source, "window source")?;
        exact_keys(
            source,
            &["name", "tag"],
            "window source",
            ErrorCode::ManifestMismatch,
        )?;
        let name = source["name"].as_str().unwrap_or("");
        let tag = source["tag"].as_u64().unwrap_or(0);
        if tag <= previous_tag || tag > u32::MAX as u64 || !names.insert(name) {
            return fail(
                ErrorCode::ManifestMismatch,
                "window roots require unique names and ascending positive u32 tags",
            );
        }
        previous_tag = tag;
        let Some(root_tag) = roots.get_mut(name) else {
            return fail(
                ErrorCode::ManifestMismatch,
                "window root must name a sensor with sample inputs",
            );
        };
        if root_tag.is_some_and(|old| old != tag) || tags.get(&tag).is_some_and(|old| *old != name)
        {
            return fail(
                ErrorCode::ManifestMismatch,
                "window root tags must bind sensors consistently",
            );
        }
        *root_tag = Some(tag);
        tags.insert(tag, name);
    }
    Ok(())
}

fn verify_window_bindings(manifest: &Value, module: &ghostflow_core::Module) -> Result<()> {
    use ghostflow_core::temporal::Operation;
    let windows: Vec<_> = manifest["signals"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|signal| signal["kind"].as_str() == Some("window"))
        .collect();
    let Some(temporal) = module.temporal_requirements() else {
        return if windows.is_empty() {
            Ok(())
        } else {
            fail(
                ErrorCode::ManifestMismatch,
                "window manifest requires GFB format 4",
            )
        };
    };
    if windows.is_empty()
        && temporal
            .strategies
            .iter()
            .all(|strategy| strategy.windows.is_empty())
    {
        return Ok(());
    }
    if windows.is_empty()
        || !matches!(
            manifest["format"].as_str(),
            Some("GhostFlow/control-v4" | "GhostFlow/control-v30")
        )
    {
        return fail(
            ErrorCode::ManifestMismatch,
            "GFB format 4 requires a control-v4 window manifest",
        );
    }
    let inputs: Vec<_> = module.input_fields().collect();
    let mut used_roots = HashSet::new();
    // The current flat manifest describes the window layout for every strategy.
    for strategy in &temporal.strategies {
        if strategy.windows.len() != windows.len() {
            return fail(
                ErrorCode::ManifestMismatch,
                "manifest window count differs from bytecode",
            );
        }
        for (actual, expected) in strategy.windows.iter().zip(&windows) {
            let operation = match actual.operation {
                Operation::Average => "average",
                Operation::Min => "min",
                Operation::Max => "max",
                Operation::Rate => "rate",
            };
            if expected["name"].as_str() != Some(actual.name.as_str())
                || expected["site"].as_u64() != Some(u64::from(actual.site))
                || expected["operation"].as_str() != Some(operation)
                || window_payload_type(expected)? != actual.payload_type
                || expected["overMs"].as_u64() != Some(actual.over_ms)
                || expected["maxAgeMs"].as_u64() != Some(actual.max_age_ms)
            {
                return fail(
                    ErrorCode::ManifestMismatch,
                    "window descriptor differs from bytecode",
                );
            }
            let dependencies = expected.get("upstreamWindows").and_then(Value::as_array);
            if dependencies.map_or(0, Vec::len) != actual.upstream_windows.len() {
                return fail(
                    ErrorCode::ManifestMismatch,
                    "window evidence dependency count differs from bytecode",
                );
            }
            for (index, expected_dependency) in actual
                .upstream_windows
                .iter()
                .zip(dependencies.into_iter().flatten())
            {
                let upstream = &strategy.windows[usize::from(*index)];
                if expected_dependency["slot"].as_u64() != Some(u64::from(*index))
                    || expected_dependency["site"].as_u64() != Some(u64::from(upstream.site))
                    || expected_dependency["name"].as_str() != Some(upstream.name.as_str())
                {
                    return fail(
                        ErrorCode::ManifestMismatch,
                        "window evidence dependency differs from bytecode",
                    );
                }
            }
            let sources = expected["sources"].as_array().unwrap();
            if sources.len() != actual.roots.len() {
                return fail(
                    ErrorCode::ManifestMismatch,
                    "window source count differs from bytecode",
                );
            }
            for (index, expected_root) in actual.roots.iter().zip(sources) {
                let root = &temporal.roots[usize::from(*index)];
                if expected_root["name"].as_str() != Some(root.name.as_str())
                    || expected_root["tag"].as_u64() != Some(u64::from(root.source_tag))
                {
                    return fail(
                        ErrorCode::ManifestMismatch,
                        "window root binding differs from bytecode",
                    );
                }
                used_roots.insert(*index);
                let sensor = manifest["sensors"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|sensor| sensor["name"] == root.name)
                    .expect("window root sensor validated before binding comparison");
                for (field, input) in [
                    ("samplePresentInput", root.present_input),
                    ("sampleEpochInput", root.epoch_input),
                    ("sampleIdInput", root.id_input),
                    ("sampleTimestampInput", root.timestamp_input),
                ] {
                    if sensor[field].as_str() != Some(inputs[usize::from(input)].0) {
                        return fail(
                            ErrorCode::ManifestMismatch,
                            "window root sample input differs from bytecode",
                        );
                    }
                }
            }
        }
    }
    if used_roots.len() != temporal.roots.len() {
        return fail(
            ErrorCode::ManifestMismatch,
            "bytecode has undeclared window roots",
        );
    }
    Ok(())
}

fn verify_debounce_descriptors(
    manifest: &serde_json::Map<String, Value>,
    generated: &mut HashSet<String>,
) -> Result<()> {
    let sensors = manifest["sensors"].as_array().unwrap();
    let signals = manifest["signals"].as_array().unwrap();
    if sensors.len() > 128 || signals.len() > 128 {
        return fail(
            ErrorCode::ManifestMismatch,
            "signal descriptor count exceeds 128",
        );
    }
    let mut roots = HashMap::new();
    for sensor in sensors {
        let sensor = value_object(sensor, "sensor")?;
        let count = SAMPLE_INPUTS
            .iter()
            .filter(|(key, _)| sensor.contains_key(*key))
            .count();
        if count == 0 {
            continue;
        }
        if count != SAMPLE_INPUTS.len() {
            return fail(
                ErrorCode::ManifestMismatch,
                "sensor sample inputs must form a complete four-field group",
            );
        }
        let name =
            sensor
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| PortablePackageError {
                    code: ErrorCode::ManifestMismatch,
                    message: "sample sensor name must be a string".into(),
                })?;
        for (key, suffix) in SAMPLE_INPUTS {
            let expected = format!("__gf_sensor_sample_{suffix}_{name}");
            if sensor.get(key).and_then(Value::as_str) != Some(expected.as_str())
                || !generated.insert(expected)
            {
                return fail(
                    ErrorCode::ManifestMismatch,
                    format!("sensor {name}.{key} must be its unique generated sample input"),
                );
            }
        }
        if roots.insert(name, None::<u64>).is_some() {
            return fail(ErrorCode::ManifestMismatch, "duplicate sample sensor");
        }
    }
    let mut tags = HashMap::new();
    let mut private_states = HashSet::new();
    let mut signal_names = HashSet::new();
    let mut window_count = 0;
    let mut window_sites = HashSet::new();
    for signal in signals {
        let descriptor = value_object(signal, "signal")?;
        let name = descriptor.get("name").and_then(Value::as_str).unwrap_or("");
        require_ghost_name(name, "signal.name")?;
        if name.starts_with("__gf_") || !signal_names.insert(name) {
            return fail(
                ErrorCode::ManifestMismatch,
                "signal name must be unique and public",
            );
        }
        if !descriptor.contains_key("kind") {
            continue;
        }
        if descriptor["kind"].as_str() == Some("window") {
            verify_window_descriptor(signal, window_count, &mut roots, &mut tags)?;
            if !window_sites.insert(descriptor["site"].as_u64().unwrap()) {
                return fail(ErrorCode::ManifestMismatch, "duplicate window site");
            }
            window_count += 1;
            continue;
        }
        let hold = descriptor["kind"].as_str() == Some("hold-last");
        if !hold && descriptor["kind"].as_str() != Some("debounce") {
            return fail(
                ErrorCode::ManifestMismatch,
                "unsupported signal descriptor kind",
            );
        }
        let payload = descriptor
            .get("payloadType")
            .and_then(Value::as_str)
            .unwrap_or("");
        let prefix = if hold { "hold_last" } else { "debounce" };
        let roles: &[(&str, &str)] = if hold {
            &HOLD_LAST_ROLES
        } else {
            &DEBOUNCE_ROLES
        };
        let scalar = manifest_capability_type(payload, "payload").is_ok();
        let mut keys = vec![
            "kind",
            "name",
            "payloadType",
            "errorType",
            "sourceMode",
            "clockInput",
            "sources",
            "states",
        ];
        keys.extend(if hold {
            ["forAtMostMs", "quality"]
        } else {
            ["stableForMs", "initial"]
        });
        if !scalar {
            keys.push("members");
        }
        exact_keys(descriptor, &keys, prefix, ErrorCode::ManifestMismatch)?;
        if !hold && payload == "Bool" {
            if !descriptor["initial"].is_boolean() {
                return fail(
                    ErrorCode::ManifestMismatch,
                    "Bool debounce initial must be Bool",
                );
            }
        } else if !hold || !scalar {
            require_ghost_name(payload, "signal.payloadType")?;
            if manifest_capability_type(payload, "payload").is_ok()
                || payload == "Result"
                || payload.starts_with("__gf_")
            {
                return fail(
                    ErrorCode::ManifestMismatch,
                    if hold {
                        "hold-last payload must be a supported scalar or finite enum"
                    } else {
                        "debounce payload must be Bool or a finite enum"
                    },
                );
            }
            let members = descriptor["members"]
                .as_array()
                .ok_or_else(|| PortablePackageError {
                    code: ErrorCode::ManifestMismatch,
                    message: "signal members must be an array".into(),
                })?;
            let mut seen = HashSet::new();
            if members.is_empty() {
                return fail(ErrorCode::ManifestMismatch, "signal enum must be nonempty");
            }
            for member in members {
                let member = member.as_str().unwrap_or("");
                require_ghost_name(member, "signal enum member")?;
                if member.starts_with("__gf_") || !seen.insert(member) {
                    return fail(
                        ErrorCode::ManifestMismatch,
                        "signal enum members must be unique public names",
                    );
                }
            }
            if let Some(expected) = fault_members(payload) {
                if members
                    .iter()
                    .filter_map(Value::as_str)
                    .ne(expected.iter().copied())
                {
                    return fail(
                        ErrorCode::ManifestMismatch,
                        "signal built-in enum members do not match their type",
                    );
                }
            }
            if !hold
                && !descriptor["initial"].as_f64().is_some_and(|value| {
                    value.fract() == 0.0 && value >= 0.0 && value < members.len() as f64
                })
            {
                return fail(
                    ErrorCode::ManifestMismatch,
                    "debounce initial is outside its enum domain",
                );
            }
        }
        if hold
            && (descriptor["errorType"].as_str() != Some("SensorFault")
                || descriptor["quality"].as_str() != Some("measured"))
        {
            return fail(
                ErrorCode::ManifestMismatch,
                "hold-last requires SensorFault and measured quality",
            );
        }
        if !hold
            && !(descriptor["errorType"].is_null()
                || descriptor["errorType"]
                    .as_str()
                    .is_some_and(|name| fault_members(name).is_some()))
        {
            return fail(
                ErrorCode::ManifestMismatch,
                "debounce errorType must be null or a compiler fault enum",
            );
        }
        let duration = if hold { "forAtMostMs" } else { "stableForMs" };
        if !descriptor[duration].as_f64().is_some_and(|value| {
            value.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(&value)
        }) {
            return fail(
                ErrorCode::ManifestMismatch,
                format!("{prefix} {duration} must be a positive safe integer Duration"),
            );
        }
        if descriptor["clockInput"].as_str() != Some("__gf_now_ms") {
            return fail(
                ErrorCode::ManifestMismatch,
                "temporal signal clockInput must be __gf_now_ms",
            );
        }
        let sources = descriptor["sources"]
            .as_array()
            .ok_or_else(|| PortablePackageError {
                code: ErrorCode::ManifestMismatch,
                message: "temporal signal sources must be an array".into(),
            })?;
        if sources.len() > 128
            || (hold && sources.is_empty())
            || descriptor["sourceMode"].as_str()
                != Some(if sources.is_empty() { "scan" } else { "sample" })
        {
            return fail(
                ErrorCode::ManifestMismatch,
                "temporal signal sourceMode must match its bounded source list",
            );
        }
        let mut previous_tag = 0;
        let mut source_names = HashSet::new();
        for source in sources {
            let source = value_object(source, "temporal signal source")?;
            exact_keys(
                source,
                &["name", "tag", "states"],
                "temporal signal source",
                ErrorCode::ManifestMismatch,
            )?;
            let source_name = source["name"].as_str().unwrap_or("");
            let tag = source["tag"].as_u64().unwrap_or(0);
            if tag <= previous_tag || tag > u32::MAX as u64 || !source_names.insert(source_name) {
                return fail(
                    ErrorCode::ManifestMismatch,
                    "temporal signal sources must have unique names and ascending positive u32 tags",
                );
            }
            previous_tag = tag;
            let Some(root_tag) = roots.get_mut(source_name) else {
                return fail(
                    ErrorCode::ManifestMismatch,
                    "temporal signal source must name a sensor with sample inputs",
                );
            };
            if root_tag.is_some_and(|old| old != tag)
                || tags.get(&tag).is_some_and(|old| *old != source_name)
            {
                return fail(
                    ErrorCode::ManifestMismatch,
                    "temporal signal source tags must bind roots consistently",
                );
            }
            *root_tag = Some(tag);
            tags.insert(tag, source_name);
            let source_states = value_object(&source["states"], "temporal signal source states")?;
            exact_keys(
                source_states,
                &DEBOUNCE_SOURCE_ROLES.map(|(role, _)| role),
                "temporal signal source states",
                ErrorCode::ManifestMismatch,
            )?;
            for (role, suffix) in DEBOUNCE_SOURCE_ROLES {
                let expected = format!("__gf_{prefix}_{suffix}_{name}_{tag}");
                if source_states[role].as_str() != Some(expected.as_str())
                    || !private_states.insert(expected.clone())
                    || generated.contains(&expected)
                {
                    return fail(
                        ErrorCode::ManifestMismatch,
                        format!("{prefix} source {role} must bind its unique generated state"),
                    );
                }
            }
        }
        let states = value_object(&descriptor["states"], "temporal signal states")?;
        exact_keys(
            states,
            &roles.iter().map(|(role, _)| *role).collect::<Vec<_>>(),
            "temporal signal states",
            ErrorCode::ManifestMismatch,
        )?;
        for &(role, suffix) in roles {
            let expected = format!("__gf_{prefix}_{suffix}_{name}");
            if states[role].as_str() != Some(expected.as_str())
                || !private_states.insert(expected.clone())
                || generated.contains(&expected)
            {
                return fail(
                    ErrorCode::ManifestMismatch,
                    format!("{prefix} {role} must bind its unique generated state"),
                );
            }
        }
    }
    if roots.values().any(Option::is_none) {
        return fail(
            ErrorCode::ManifestMismatch,
            "sensor sample inputs require a temporal signal consumer",
        );
    }
    if private_states.len() > 128 {
        return fail(
            ErrorCode::ManifestMismatch,
            "temporal signal generated resources exceed the 128 field profile",
        );
    }
    Ok(())
}

fn live_range_matches(
    version: u16,
    schedule: &Value,
    d: &ghostflow_core::context_vm::ScheduleDescriptor,
) -> bool {
    use ghostflow_core::context_vm::ScheduleDefinition;
    use serde_json::json;
    if d.clock_hold_ms.is_some() || d.when != [1, 1] || d.cancel != [1, 0] {
        return false;
    }
    let (mut expected, basis) = match &d.definition {
        ScheduleDefinition::UtcRange {
            starts_ms,
            duration_ms,
            duration,
            start,
        } if matches!(version, 19 | 30)
            && start.id != 0
            && start.operator_editable
            && duration.id == 0
            && starts_ms == &[start.initial_ms] =>
        {
            (
                json!({"kind":"daily", "atMs":start.initial_ms}),
                json!({"kind":"range", "durationMs":duration_ms, "startConfig":start.name, "startConfigId":start.id}),
            )
        }
        ScheduleDefinition::ConfigDailySlots {
            timezone,
            setting,
            operator_editable: true,
            grid_ms,
            initial_minutes,
            range_duration_ms: Some(duration),
            dst_missing: 0,
            dst_repeated: 0,
            ..
        } if matches!(version, 20 | 30) && timezone == "UTC" => (
            json!({"kind":"daily-slots", "selectedConfig":setting, "gridMs":grid_ms, "slots":initial_minutes}),
            json!({"kind":"range", "durationMs":duration}),
        ),
        _ => return false,
    };
    expected["name"] = json!(d.name);
    expected["site"] = json!(d.site);
    expected["timezone"] = json!("UTC");
    expected["dstMissing"] = json!("skip");
    expected["dstRepeated"] = json!("first");
    expected["policy"] = json!({"basis":basis, "when":"true", "cancelWhen":"false",
        "clock":"trusted_only", "gapMs":d.gap_ms, "recovery":"baseline", "fallback":"skip"});
    schedule == &expected
}

fn live_config_metadata_matches(
    c: &Value,
    d: &ghostflow_core::settings_stream::ConfigDescriptor,
) -> bool {
    let mut keys = vec!["id", "name", "type", "value"];
    if d.kind == 3 {
        keys.extend(["gridMs", "capacity"]);
    } else {
        keys.extend(["initialOffset", "initialEndOffset"]);
        if !matches!((c["initialOffset"].as_u64(), c["initialEndOffset"].as_u64()), (Some(a),Some(b)) if a < b && b <= 9_007_199_254_740_991)
        {
            return false;
        }
        if canonical_quantity_unit(&d.semantic_type).is_some() {
            keys.push("canonicalUnit");
        }
    }
    if let Some(settings) = c.get("settings") {
        keys.push("settings");
        if !matches!(settings["access"].as_str(), Some("operator" | "designer")) {
            return false;
        }
        let mut fields = vec!["access"];
        if let Some(label) = settings.get("label") {
            if !label
                .as_str()
                .is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= 128)
            {
                return false;
            }
            fields.push("label");
        }
        if d.kind == 1 || d.kind == 2 {
            if d.bounds.is_none() {
                return false;
            }
            fields.extend(["min", "max", "step"]);
            let step = match d.semantic_type.as_str() {
                "Temperature" => {
                    keys.push("displayUnit");
                    if !matches!(c["displayUnit"].as_str(), Some("°C" | "K")) {
                        return false;
                    }
                    Some("TemperatureDelta")
                }
                "TimeOfDay" | "DateTime" => Some("Duration"),
                "Date" => Some("Int"),
                _ => None,
            };
            if let Some(step) = step {
                fields.push("stepType");
                if settings["stepType"] != step {
                    return false;
                }
            }
        }
        if !settings
            .as_object()
            .is_some_and(|o| o.keys().all(|k| fields.contains(&k.as_str())))
        {
            return false;
        }
    }
    c.as_object()
        .is_some_and(|o| o.len() == keys.len() && keys.iter().all(|k| o.contains_key(*k)))
}

fn verify_config_bindings(manifest: &Value, module: &ghostflow_core::Module) -> Result<()> {
    use ghostflow_core::{
        context_vm::ScheduleDefinition, schedule_vm::PulseDescriptor, settings_stream::ConfigValue,
        Type, Value as MachineValue,
    };
    let mismatch = |message: &str| PortablePackageError {
        code: ErrorCode::ManifestMismatch,
        message: message.into(),
    };
    let temporal = module
        .temporal_requirements()
        .ok_or_else(|| mismatch("config streams require context clock bindings"))?;
    let schedules = module
        .schedule_requirements()
        .ok_or_else(|| mismatch("config streams require context descriptors"))?;
    if module.objective_requirements().is_some()
        || temporal.strategies.iter().any(|s| !s.windows.is_empty())
        || module
            .true_for_requirements()
            .is_some_and(|r| r.strategies.iter().any(|s| !s.signals.is_empty()))
        || !manifest["signals"].as_array().unwrap().is_empty()
    {
        return Err(mismatch(
            "portable GFB11 profile supports scalar configs and Periodic schedules only",
        ));
    }
    let solar_profile = module.bytecode_format_version() == 16;
    let weekday_profile = module.bytecode_format_version() == 26
        || module.bytecode_format_version() == 30 && manifest.get("weekdayConditions").is_some();
    let configs = manifest["configs"].as_array().unwrap();
    let manifest_schedules = manifest["schedules"].as_array().unwrap();
    let version = module.bytecode_format_version();
    let is_range = |s: &&Value| s["policy"]["basis"]["kind"] == "range";
    let mut ranges = manifest_schedules.iter().filter(is_range);
    let range = ranges.next();
    let live = matches!(version, 19 | 20) || version == 30 && range.is_some();
    if live
        && (range.is_none()
            || ranges.next().is_some()
            || version != 30 && manifest_schedules.len() != 1
            || schedules.strategies.len() != 1
            || manifest["name"] != module.name()
            || configs
                .iter()
                .filter(|c| c["type"] == "TimeOfDay" || c.get("capacity").is_some())
                .count()
                != 1
            || configs
                .iter()
                .map(|c| c["name"].as_str())
                .collect::<HashSet<_>>()
                .len()
                != configs.len())
    {
        return Err(mismatch(
            "expected one live Range and distinct config names",
        ));
    }
    let weekdays = manifest["weekdayConditions"].as_array();
    if weekday_profile && !weekdays.is_some_and(|items| !items.is_empty()) {
        return Err(mismatch("missing weekday conditions"));
    }
    if configs.is_empty() && manifest_schedules.is_empty() && !solar_profile && !weekday_profile {
        return Err(mismatch(
            "portable GFB11 profile requires configs or Periodic schedules",
        ));
    }
    let scalar_matches = |actual: MachineValue, expected: &Value| match actual {
        MachineValue::Bool(value) => expected.as_bool() == Some(value),
        MachineValue::Int(value) => expected.as_i64() == Some(i64::from(value)),
        MachineValue::Number(value) => expected.as_f64() == Some(value),
    };
    let inputs: HashMap<_, _> = module.input_fields().collect();
    let mut generated = HashMap::new();
    if !manifest_schedules.is_empty() || weekday_profile {
        generated.insert("__gf_now_ms".to_owned(), Type::Number);
        generated.insert("__gf_time_epoch".to_owned(), Type::Number);
    }
    for strategy in &schedules.strategies {
        let weekday_count = weekdays.map_or(0, Vec::len);
        if strategy.schedules.len() != configs.len() + manifest_schedules.len() + weekday_count {
            return Err(mismatch(
                "manifest config/schedule count differs from bytecode",
            ));
        }
        let mut ids = HashSet::new();
        let mut sites = HashSet::new();
        for descriptor in &strategy.schedules {
            if let PulseDescriptor::Weekday(weekday) = descriptor {
                let projection = |suffix| format!("__gf_weekday_{}_{suffix}", weekday.site);
                let expected = serde_json::json!({
                    "site": weekday.site, "timezone": weekday.timezone, "mask": weekday.mask,
                    "result": {"value": "Bool", "error": "ClockFault"},
                    "projectionInputs": {"ok": projection("ok"), "value": projection("value"), "fault": projection("fault")}
                });
                if !sites.insert(weekday.site)
                    || !weekdays.is_some_and(|items| items.iter().any(|item| *item == expected))
                {
                    return Err(mismatch("weekday condition differs from bytecode"));
                }
                for (suffix, ty) in [
                    ("ok", Type::Bool),
                    ("value", Type::Bool),
                    ("fault", Type::Number),
                ] {
                    generated.insert(projection(suffix), ty);
                }
                continue;
            }
            let PulseDescriptor::Config(config) = descriptor else {
                let PulseDescriptor::Context(periodic) = descriptor else {
                    return Err(mismatch(
                        "portable GFB11 profile requires Periodic schedule preludes",
                    ));
                };
                if live
                    && matches!(
                        periodic.definition,
                        ScheduleDefinition::UtcRange { .. }
                            | ScheduleDefinition::ConfigDailySlots { .. }
                    )
                {
                    if !sites.insert(periodic.site)
                        || !range.is_some_and(|s| live_range_matches(version, s, periodic))
                    {
                        return Err(mismatch("live UTC Range differs from bytecode"));
                    }
                    continue;
                }
                if let ScheduleDefinition::CivilPulse {
                    timezone,
                    dst_missing,
                    dst_repeated,
                    weekday_mask,
                    starts,
                } = &periodic.definition
                {
                    let mut expected = serde_json::json!({"site":periodic.site,"name":periodic.name,"timezone":timezone,
                        "dstMissing":(["skip","next_valid"][usize::from(*dst_missing)]),
                        "dstRepeated":(["first","second","both","skip"][usize::from(*dst_repeated)]),
                        "policy":{"basis":"pulse","when":"true","clock":"trusted_only","gapMs":periodic.gap_ms,"recovery":"baseline","fallback":"skip"}});
                    if starts[0].0 == 0 {
                        expected["kind"] = "daily".into();
                        expected["atMs"] = starts[0].1.into();
                        if *weekday_mask != 0 {
                            expected["day"] =
                                serde_json::json!({"kind":"weekday","mask":weekday_mask});
                        }
                    } else {
                        expected["kind"] = "daily-slots".into();
                        expected["gridMs"] = 900000.into();
                        expected["slots"] = Value::Array(
                            starts
                                .iter()
                                .map(|(_, ms)| Value::from(ms / 60_000))
                                .collect(),
                        );
                    }
                    if !sites.insert(periodic.site)
                        || periodic.when != [1, 1]
                        || !manifest_schedules.contains(&expected)
                    {
                        return Err(mismatch("civil pulse differs from bytecode"));
                    }
                    continue;
                }
                if version == 30
                    && matches!(
                        periodic.definition,
                        ScheduleDefinition::AtPulse { .. } | ScheduleDefinition::AtWindow { .. }
                    )
                {
                    let (at, basis) = match periodic.definition {
                        ScheduleDefinition::AtPulse { at_ms } => {
                            (at_ms, serde_json::json!("pulse"))
                        }
                        ScheduleDefinition::AtWindow { at_ms, duration_ms } => (
                            at_ms,
                            serde_json::json!({"kind":"window","durationMs":duration_ms}),
                        ),
                        _ => unreachable!(),
                    };
                    let expected = serde_json::json!({"kind":"at","site":periodic.site,"name":periodic.name,"atMs":at,
                        "policy":{"basis":basis,"when":"true","clock":"trusted_only","gapMs":periodic.gap_ms,"recovery":"baseline","fallback":"skip"}});
                    if !sites.insert(periodic.site)
                        || periodic.when != [1, 1]
                        || periodic.cancel != [1, 0]
                        || !manifest_schedules.contains(&expected)
                    {
                        return Err(mismatch("At differs from bytecode"));
                    }
                    continue;
                }
                if version == 30
                    && matches!(
                        periodic.definition,
                        ScheduleDefinition::SolarContext { .. }
                            | ScheduleDefinition::UtcDaily { .. }
                    )
                {
                    let kind =
                        if matches!(periodic.definition, ScheduleDefinition::SolarContext { .. }) {
                            "solar"
                        } else {
                            "daily"
                        };
                    if !sites.insert(periodic.site)
                        || !manifest_schedules.iter().any(|s| {
                            s["kind"] == kind && s["site"].as_u64() == Some(periodic.site.into())
                        })
                    {
                        return Err(mismatch("duplicate or mismatched schedule site"));
                    }
                    continue; // Checked by the per-kind validators below.
                }
                if solar_profile
                    && matches!(
                        &periodic.definition,
                        ScheduleDefinition::SolarContext { .. }
                    )
                {
                    sites.insert(periodic.site);
                    continue;
                }
                let ScheduleDefinition::Periodic {
                    epoch_id,
                    anchor_ms,
                    every,
                } = &periodic.definition
                else {
                    return Err(mismatch(
                        "portable GFB11 profile requires Periodic schedule preludes",
                    ));
                };
                let expected = manifest_schedules
                    .iter()
                    .find(|entry| entry["site"].as_u64() == Some(u64::from(periodic.site)))
                    .ok_or_else(|| mismatch("Periodic site differs from bytecode"))?;
                let object = value_object(expected, "GFB11 Periodic schedule")?;
                exact_keys(
                    object,
                    &[
                        "kind",
                        "every",
                        "anchor",
                        "intervalChange",
                        "site",
                        "name",
                        "policy",
                    ],
                    "GFB11 Periodic schedule",
                    ErrorCode::ManifestMismatch,
                )?;
                let anchor = value_object(&expected["anchor"], "GFB11 Periodic anchor")?;
                exact_keys(
                    anchor,
                    &["kind", "instantMs"],
                    "GFB11 Periodic anchor",
                    ErrorCode::ManifestMismatch,
                )?;
                let interval = value_object(&expected["every"], "GFB11 Periodic interval")?;
                let interval_keys: &[&str] = if every.id == 0 {
                    &["expression", "initialMs"]
                } else {
                    &["expression", "initialMs", "config", "configId"]
                };
                exact_keys(
                    interval,
                    interval_keys,
                    "GFB11 Periodic interval",
                    ErrorCode::ManifestMismatch,
                )?;
                let policy = value_object(&expected["policy"], "GFB11 Periodic policy")?;
                exact_keys(
                    policy,
                    &["basis", "when", "clock", "gapMs", "recovery", "fallback"],
                    "GFB11 Periodic policy",
                    ErrorCode::ManifestMismatch,
                )?;
                if !sites.insert(periodic.site)
                    || expected["kind"].as_str() != Some("periodic")
                    || expected["name"].as_str() != Some(periodic.name.as_str())
                    || expected["intervalChange"].as_str() != Some("preserve_anchor")
                    || anchor["kind"].as_str() != Some("instant")
                    || anchor["instantMs"].as_u64() != Some(*anchor_ms)
                    || epoch_id != &format!("instant:{anchor_ms}")
                    || interval["initialMs"].as_u64() != Some(every.initial_ms)
                    || policy["basis"].as_str() != Some("pulse")
                    || policy["when"].as_str() != Some("true")
                    || periodic.when != [1, 1]
                    || periodic.cancel != [1, 0]
                    || policy["clock"].as_str() != Some("trusted_only")
                    || policy["gapMs"].as_u64() != Some(periodic.gap_ms)
                    || policy["recovery"].as_str() != Some("baseline")
                    || policy["fallback"].as_str() != Some("skip")
                {
                    return Err(mismatch("GFB11 Periodic descriptor differs from bytecode"));
                }
                if every.id == 0 {
                    // The compiler stores the source expression for display. The
                    // verified milliseconds above are the executable interval.
                    if !interval["expression"].is_string() && !interval["expression"].is_array() {
                        return Err(mismatch("invalid fixed Periodic interval expression"));
                    }
                    continue;
                }
                let config = configs
                    .iter()
                    .find(|entry| entry["id"].as_u64() == Some(u64::from(every.id)))
                    .ok_or_else(|| mismatch("Periodic config identity differs from bytecode"))?;
                if interval["configId"].as_u64() != Some(u64::from(every.id))
                    || interval["config"].as_str() != Some(every.name.as_str())
                    || interval["expression"].as_str() != Some(every.name.as_str())
                    || config["name"].as_str() != Some(every.name.as_str())
                    || config["type"].as_str() != Some("Duration")
                    || config["value"].as_u64() != Some(every.initial_ms)
                    || (config["settings"]["access"].as_str() == Some("operator"))
                        != every.operator_editable
                {
                    return Err(mismatch("GFB11 Periodic descriptor differs from bytecode"));
                }
                let (min, max, step) = match config["settings"].get("min") {
                    Some(_) => (
                        config["settings"]["min"].as_u64(),
                        config["settings"]["max"].as_u64(),
                        config["settings"]["step"].as_u64(),
                    ),
                    None => (Some(1), Some(9_007_199_254_740_991), Some(1)),
                };
                if min != Some(every.min_ms)
                    || max != Some(every.max_ms)
                    || step != Some(every.step_ms)
                {
                    return Err(mismatch(
                        "GFB11 Periodic bounds differ from config bytecode",
                    ));
                }
                continue;
            };
            if (config.kind == 3 && !(version == 20 || version == 30 && live))
                || (solar_profile && config.kind != 0)
            {
                return Err(mismatch("portable config profile requires scalar payloads"));
            }
            let expected = configs
                .iter()
                .find(|entry| entry["id"].as_u64() == Some(u64::from(config.id)))
                .ok_or_else(|| mismatch("manifest config identity differs from bytecode"))?;
            if !ids.insert(config.id)
                || (live && !live_config_metadata_matches(expected, config))
                || expected["name"].as_str() != Some(config.name.as_str())
                || expected["type"].as_str() != Some(config.semantic_type.as_str())
                || (expected["settings"]["access"].as_str() == Some("operator"))
                    != config.operator_editable
                || expected["settings"].get("apply").is_some()
            {
                return Err(mismatch("manifest config descriptor differs from bytecode"));
            }
            if let ConfigValue::Slots(rows) = &config.initial {
                // The core already checked ordered, unique grid minutes and assigned keys.
                let millis: Vec<_> = rows.iter().map(|(_, m)| u64::from(*m) * 60_000).collect();
                if !(1..=8).contains(&config.capacity)
                    || 86_400_000 % config.grid_ms != 0
                    || expected["capacity"] != config.capacity
                    || expected["gridMs"] != config.grid_ms
                    || expected["value"] != serde_json::json!(millis)
                    || !range.is_some_and(|s| s["selectedConfig"] == config.name)
                {
                    return Err(mismatch(
                        "TimeSlots config differs from bytecode or device bounds",
                    ));
                }
                continue;
            }
            for (suffix, ty) in [
                ("ok", Type::Bool),
                ("value", initial_type(config)),
                ("fault", Type::Number),
            ] {
                generated.insert(format!("__gf_config_{}_{}", config.id, suffix), ty);
            }
            let ConfigValue::Scalar(initial) = config.initial else {
                return Err(mismatch("portable config profile requires scalar payloads"));
            };
            let initial_matches = scalar_matches(initial, &expected["value"]);
            let bounds_match = match config.bounds {
                Some((min, max, step)) => [("min", min), ("max", max), ("step", step)]
                    .iter()
                    .all(|(name, value)| scalar_matches(*value, &expected["settings"][*name])),
                None => ["min", "max", "step"]
                    .iter()
                    .all(|name| expected["settings"].get(*name).is_none()),
            };
            if !initial_matches || !bounds_match {
                return Err(mismatch(
                    "manifest config initial value or bounds differ from bytecode",
                ));
            }
        }
        if ids.len() != configs.len() || sites.len() != manifest_schedules.len() + weekday_count {
            return Err(mismatch(
                "GFB11 config or Periodic identity count differs from bytecode",
            ));
        }
    }
    if generated
        .iter()
        .any(|(name, ty)| inputs.get(name.as_str()) != Some(ty))
        || inputs.iter().any(|(name, ty)| {
            (name.starts_with("__gf_config_") || name.starts_with("__gf_weekday_"))
                && generated.get(*name) != Some(ty)
        })
    {
        return Err(mismatch("GFB11 generated input ports differ from bytecode"));
    }
    Ok(())
}

fn initial_type(
    config: &ghostflow_core::settings_stream::ConfigDescriptor,
) -> ghostflow_core::Type {
    match config.kind {
        0 => ghostflow_core::Type::Bool,
        1 => ghostflow_core::Type::Int,
        _ => ghostflow_core::Type::Number,
    }
}

fn verify_debounce_bindings(manifest: &Value, module: &ghostflow_core::Module) -> Result<()> {
    use ghostflow_core::{Type, Value as MachineValue};
    if module.bytecode_format_version() == 30
        && (module.true_for_requirements().is_some() || module.objective_requirements().is_some())
    {
        return fail(
            ErrorCode::ManifestMismatch,
            "certified interval and PID require a qualified host",
        );
    }
    if matches!(module.bytecode_format_version(), 11 | 16 | 19 | 20 | 26)
        || module.bytecode_format_version() == 30
            && module
                .schedule_requirements()
                .is_some_and(|s| !s.strategies[0].schedules.is_empty())
    {
        verify_config_bindings(manifest, module)?;
    } else {
        if module.bytecode_format_version() == 30
            && (manifest.get("weekdayConditions").is_some()
                || ["configs", "schedules"]
                    .iter()
                    .any(|k| !manifest[*k].as_array().is_some_and(Vec::is_empty)))
        {
            return fail(
                ErrorCode::ManifestMismatch,
                "unexpected context descriptors",
            );
        }
        verify_window_bindings(manifest, module)?;
    }
    let inputs: HashMap<_, _> = module.input_fields().collect();
    let states: HashMap<_, _> = module
        .state_fields()
        .map(|(name, ty, value)| (name, (ty, value)))
        .collect();
    let mut expected_states = HashSet::new();
    let mut expected_samples = HashSet::new();
    for signal in manifest["signals"].as_array().unwrap() {
        let hold = signal["kind"].as_str() == Some("hold-last");
        if !hold && signal["kind"].as_str() != Some("debounce") {
            continue;
        }
        if inputs.get("__gf_now_ms") != Some(&Type::Number) {
            return fail(
                ErrorCode::ManifestMismatch,
                "temporal signal clock binding is missing or not Number",
            );
        }
        let payload = signal["payloadType"].as_str().unwrap();
        let initial = if hold {
            match payload {
                "Bool" => MachineValue::Bool(false),
                "Int" => MachineValue::Int(0),
                _ => MachineValue::Number(0.0),
            }
        } else if payload == "Bool" {
            MachineValue::Bool(signal["initial"].as_bool().unwrap())
        } else {
            MachineValue::Number(signal["initial"].as_f64().unwrap())
        };
        let roles: &[(&str, &str)] = if hold {
            &HOLD_LAST_ROLES
        } else {
            &DEBOUNCE_ROLES
        };
        for &(role, _) in roles {
            let name = signal["states"][role].as_str().unwrap();
            let default = match role {
                "stable" | "candidate" | "value" => initial,
                "candidateActive" | "available" | "held" | "maskedFaultPresent" => {
                    MachineValue::Bool(false)
                }
                "heldId" => MachineValue::Number(-1.0),
                "maskedFaultCode" => MachineValue::Number(3.0),
                _ => MachineValue::Number(0.0),
            };
            if states.get(name) != Some(&(default.value_type(), default)) {
                return fail(
                    ErrorCode::ManifestMismatch,
                    format!(
                        "temporal signal state {name} has a missing or mismatched bytecode type/default"
                    ),
                );
            }
            expected_states.insert(name);
        }
        for source in signal["sources"].as_array().unwrap() {
            for (role, _) in DEBOUNCE_SOURCE_ROLES {
                let name = source["states"][role].as_str().unwrap();
                let default = MachineValue::Number(if role == "lastId" { -1.0 } else { 0.0 });
                if states.get(name) != Some(&(Type::Number, default)) {
                    return fail(ErrorCode::ManifestMismatch, format!("temporal signal source state {name} has a missing or mismatched bytecode type/default"));
                }
                expected_states.insert(name);
            }
        }
    }
    for sensor in manifest["sensors"].as_array().unwrap() {
        for (key, _) in SAMPLE_INPUTS {
            if let Some(name) = sensor.get(key).and_then(Value::as_str) {
                let ty = if key == "samplePresentInput" {
                    Type::Bool
                } else {
                    Type::Number
                };
                if inputs.get(name) != Some(&ty) {
                    return fail(
                        ErrorCode::ManifestMismatch,
                        format!(
                            "sensor sample input {name} has a missing or mismatched bytecode type"
                        ),
                    );
                }
                expected_samples.insert(name);
            }
        }
    }
    if states.keys().any(|name| {
        (name.starts_with("__gf_debounce_") || name.starts_with("__gf_hold_last_"))
            && !expected_states.contains(name)
    }) || inputs
        .keys()
        .any(|name| name.starts_with("__gf_sensor_sample_") && !expected_samples.contains(name))
    {
        return fail(
            ErrorCode::ManifestMismatch,
            "bytecode contains undeclared temporal signal bindings",
        );
    }
    Ok(())
}

fn verify_adapt_bindings(manifest: &Value, module: &ghostflow_core::Module) -> Result<()> {
    let Some(policy) = manifest.get("adaptPolicy") else {
        if module
            .strategy_bindings()
            .any(|(name, _, _, _)| name != "control")
            || module.strategy_bindings().count() != 1
        {
            return fail(
                ErrorCode::ManifestMismatch,
                "adaptive bytecode requires paired strategy descriptors",
            );
        }
        return Ok(());
    };
    let policy = value_object(policy, "manifest.adaptPolicy")?;
    exact_keys(
        policy,
        &["name", "selection"],
        "manifest.adaptPolicy",
        ErrorCode::ManifestMismatch,
    )?;
    require_ghost_name(
        policy["name"].as_str().unwrap_or(""),
        "manifest.adaptPolicy.name",
    )?;
    if policy["selection"].as_str() != Some("highest-priority-unique") {
        return fail(
            ErrorCode::ManifestMismatch,
            "unsupported adaptive selection",
        );
    }
    let descriptors = manifest["strategies"]
        .as_array()
        .ok_or_else(|| PortablePackageError {
            code: ErrorCode::ManifestMismatch,
            message: "adaptive strategies must be an array".into(),
        })?;
    let bindings: Vec<_> = module.strategy_bindings().collect();
    if descriptors.is_empty() || descriptors.len() != bindings.len() {
        return fail(
            ErrorCode::ManifestMismatch,
            "adaptive strategy count does not match bytecode",
        );
    }
    fn capability(query: &mut Vec<u8>, kind: &str, name: &str, ty: &str) -> Result<()> {
        require_ghost_name(name, "adaptive capability name")?;
        query.push(1);
        for text in [kind, name] {
            query.extend((text.len() as u16).to_le_bytes());
            query.extend(text.as_bytes());
        }
        query.push(
            match manifest_capability_type(ty, "adaptive capability type")? {
                "bool" => 1,
                "int" => 3,
                _ => 2,
            },
        );
        Ok(())
    }
    for (descriptor, (name, priority, actual_query, outputs)) in descriptors.iter().zip(bindings) {
        let descriptor = value_object(descriptor, "adaptive strategy")?;
        exact_keys(
            descriptor,
            &["name", "priority", "match", "outputNames"],
            "adaptive strategy",
            ErrorCode::ManifestMismatch,
        )?;
        let expected_outputs: Vec<Value> = outputs
            .iter()
            .map(|name| Value::String((*name).into()))
            .collect();
        if descriptor["name"].as_str() != Some(name)
            || descriptor["priority"].as_i64() != Some(i64::from(priority))
            || descriptor["outputNames"].as_array() != Some(&expected_outputs)
        {
            return fail(
                ErrorCode::ManifestMismatch,
                "adaptive strategy descriptor does not match bytecode",
            );
        }
        let mut query = Vec::new();
        let mut count = 0u16;
        for output in manifest["outputs"].as_array().unwrap() {
            capability(
                &mut query,
                "actuator",
                output["name"].as_str().unwrap_or(""),
                output["type"].as_str().unwrap_or(""),
            )?;
            count += 1;
        }
        if descriptor["match"].as_str() != Some("always") {
            let matches = descriptor["match"]
                .as_array()
                .ok_or_else(|| PortablePackageError {
                    code: ErrorCode::ManifestMismatch,
                    message: "adaptive match must be always or capabilities".into(),
                })?;
            if matches.is_empty() || matches.len() > 128 {
                return fail(ErrorCode::ManifestMismatch, "adaptive match count invalid");
            }
            let mut seen = HashSet::new();
            for matched in matches {
                let matched = value_object(matched, "adaptive match")?;
                exact_keys(
                    matched,
                    &["role", "kind", "type"],
                    "adaptive match",
                    ErrorCode::ManifestMismatch,
                )?;
                let kind = matched["kind"].as_str().unwrap_or("");
                let role = matched["role"].as_str().unwrap_or("");
                let ty = matched["type"].as_str().unwrap_or("");
                let field = match kind {
                    "sensor" => "sensors",
                    "actuator" => "outputs",
                    _ => {
                        return fail(
                            ErrorCode::ManifestMismatch,
                            "unsupported adaptive match kind",
                        )
                    }
                };
                if !seen.insert((kind, role))
                    || !manifest[field].as_array().unwrap().iter().any(|declared| {
                        declared["name"].as_str() == Some(role)
                            && declared["type"].as_str() == Some(ty)
                    })
                {
                    return fail(
                        ErrorCode::ManifestMismatch,
                        "adaptive match is not a declared typed capability",
                    );
                }
                capability(&mut query, kind, role, ty)?;
                count += 1;
            }
        }
        query.push(2);
        query.extend(count.to_le_bytes());
        if query != actual_query {
            return fail(
                ErrorCode::ManifestMismatch,
                "adaptive capability query does not match bytecode",
            );
        }
    }
    Ok(())
}

// Acquisition metadata is executable host behavior, even though it is not GFB
// bytecode. Native admission validates its domains without rewriting source.
fn verify_sensor_conditioning(sensor: &serde_json::Map<String, Value>, label: &str) -> Result<()> {
    let invalid = |field: &str| PortablePackageError {
        code: ErrorCode::ManifestMismatch,
        message: format!("{label}.{field} has invalid sensor conditioning metadata"),
    };
    let allowed = [
        "name",
        "type",
        "sampleMs",
        "staleMs",
        "recoverSamples",
        "window",
        "filter",
        "validMin",
        "validMax",
        "valueInput",
        "okInput",
        "faultInput",
        "optional",
        "alpha",
        "canonicalUnit",
        "samplePresentInput",
        "sampleEpochInput",
        "sampleIdInput",
        "sampleTimestampInput",
    ];
    if sensor
        .keys()
        .any(|field| !allowed.contains(&field.as_str()))
    {
        return Err(invalid("keys"));
    }
    let payload = sensor
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("type"))?;
    manifest_capability_type(payload, label)?;
    for field in ["sampleMs", "staleMs", "recoverSamples", "window"] {
        let value = sensor.get(field).ok_or_else(|| invalid(field))?;
        if !value.is_null() {
            let number = value.as_f64().ok_or_else(|| invalid(field))?;
            let maximum = if matches!(field, "recoverSamples" | "window") {
                31.0
            } else {
                9007199254740991.0
            };
            if number.fract() != 0.0 || !(1.0..=maximum).contains(&number) {
                return Err(invalid(field));
            }
        }
    }
    if sensor
        .get("optional")
        .is_some_and(|value| !value.is_boolean())
    {
        return Err(invalid("optional"));
    }
    let min = sensor.get("validMin").ok_or_else(|| invalid("validMin"))?;
    let max = sensor.get("validMax").ok_or_else(|| invalid("validMax"))?;
    if min.is_null() != max.is_null() {
        return Err(invalid("validMin"));
    }
    let bounds = match payload {
        "Int" => Some((-2147483648.0, 2147483647.0, true)),
        "Duration" => Some((0.0, 9007199254740991.0, true)),
        "Date" => Some((0.0, 2932896.0, true)),
        "TimeOfDay" => Some((0.0, 86399999.0, true)),
        "DateTime" => Some((0.0, 253402300799999.0, true)),
        "Percent" => Some((0.0, 100.0, false)),
        "RelativeHumidity" => Some((0.0, 1.0, false)),
        _ => None,
    };
    if !min.is_null() {
        if payload == "Bool" {
            return Err(invalid("validMin"));
        }
        let lower = min
            .as_f64()
            .filter(|value| value.is_finite())
            .ok_or_else(|| invalid("validMin"))?;
        let upper = max
            .as_f64()
            .filter(|value| value.is_finite())
            .ok_or_else(|| invalid("validMax"))?;
        if lower > upper {
            return Err(invalid("validMin"));
        }
        if let Some((domain_min, domain_max, exact)) = bounds {
            for value in [lower, upper] {
                if !(domain_min..=domain_max).contains(&value) || exact && value.fract() != 0.0 {
                    return Err(invalid("validMin"));
                }
            }
        }
    }
    let filter = sensor.get("filter").ok_or_else(|| invalid("filter"))?;
    let window = &sensor["window"];
    if filter.is_null() {
        if !window.is_null() || sensor.contains_key("alpha") {
            return Err(invalid("filter"));
        }
    } else {
        if !matches!(payload, "Number" | "Percent") && canonical_quantity_unit(payload).is_none() {
            return Err(invalid("filter"));
        }
        let kind = filter.as_str().ok_or_else(|| invalid("filter"))?;
        let n = window.as_f64().ok_or_else(|| invalid("window"))?;
        match kind {
            "median" if n as u32 % 2 == 1 && !sensor.contains_key("alpha") => {}
            "moving_average" if !sensor.contains_key("alpha") => {}
            "ema" if n == 1.0 => {
                let alpha = sensor
                    .get("alpha")
                    .and_then(Value::as_f64)
                    .ok_or_else(|| invalid("alpha"))?;
                if !alpha.is_finite() || !(0.0 < alpha && alpha <= 1.0) {
                    return Err(invalid("alpha"));
                }
            }
            _ => return Err(invalid("filter")),
        }
    }
    let name = sensor
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("name"))?;
    for (field, role) in [
        ("valueInput", "value"),
        ("okInput", "ok"),
        ("faultInput", "fault"),
    ] {
        if sensor.get(field).and_then(Value::as_str)
            != Some(format!("__gf_sensor_{role}_{name}").as_str())
        {
            return Err(invalid(field));
        }
    }
    let count = SAMPLE_INPUTS
        .iter()
        .filter(|(field, _)| sensor.contains_key(*field))
        .count();
    if count != 0 && count != SAMPLE_INPUTS.len() {
        return Err(invalid("samplePresentInput"));
    }
    for (field, role) in SAMPLE_INPUTS {
        if count != 0
            && sensor.get(field).and_then(Value::as_str)
                != Some(format!("__gf_sensor_sample_{role}_{name}").as_str())
        {
            return Err(invalid(field));
        }
    }
    Ok(())
}

fn verify_solar_bindings(manifest: &Value, module: &ghostflow_core::Module) -> Result<()> {
    use ghostflow_core::{context_vm::ScheduleDefinition, schedule_vm::PulseDescriptor};
    let mismatch = |message: &str| PortablePackageError {
        code: ErrorCode::ManifestMismatch,
        message: message.into(),
    };
    for field in [
        "signals",
        "providers",
        "calendars",
        "naturalConditions",
        "calendarConditions",
        "objectives",
        "adaptSettings",
        "resources",
    ] {
        if manifest
            .get(field)
            .is_some_and(|value| !value.as_array().is_some_and(Vec::is_empty))
        {
            return Err(mismatch("signed GFB16 admits only ordinary Solar pulses"));
        }
    }
    let unified = module.bytecode_format_version() == 30;
    let expected = manifest["schedules"]
        .as_array()
        .filter(|schedules| !schedules.is_empty())
        .ok_or_else(|| mismatch("Solar schedules missing"))?;
    let solar = |d: &&PulseDescriptor| matches!(d, PulseDescriptor::Context(c) if matches!(c.definition, ScheduleDefinition::SolarContext { .. }));
    let requirements = module
        .schedule_requirements()
        .ok_or_else(|| mismatch("Solar bytecode descriptors missing"))?;
    for strategy in &requirements.strategies {
        if strategy
            .schedules
            .iter()
            .filter(|descriptor| {
                if unified {
                    solar(descriptor)
                } else {
                    !matches!(descriptor, PulseDescriptor::Config(_))
                }
            })
            .count()
            != expected
                .iter()
                .filter(|s| !unified || s["kind"] == "solar")
                .count()
        {
            return Err(mismatch("Solar schedule count differs from bytecode"));
        }
        let mut sites = HashSet::new();
        for descriptor in &strategy.schedules {
            if unified && !solar(&descriptor) || matches!(descriptor, PulseDescriptor::Config(_)) {
                continue;
            }
            let PulseDescriptor::Context(actual) = descriptor else {
                return Err(mismatch("Solar requires context descriptors"));
            };
            let ScheduleDefinition::SolarContext {
                timezone,
                latitude,
                longitude,
                event,
                offset_ms,
                fallback_time_ms,
                config_ids,
                weekday_mask,
            } = &actual.definition
            else {
                return Err(mismatch("signed GFB16 admits only Solar descriptors"));
            };
            let schedule = expected
                .iter()
                .find(|value| value["site"].as_u64() == Some(u64::from(actual.site)))
                .ok_or_else(|| mismatch("Solar site differs from bytecode"))?;
            exact_keys(
                value_object(schedule, "Solar schedule")?,
                &[
                    "kind",
                    "site",
                    "name",
                    "timezone",
                    "latitude",
                    "longitude",
                    "event",
                    "offsetMs",
                    "configIds",
                    "policy",
                ],
                "Solar schedule",
                ErrorCode::ManifestMismatch,
            )?;
            let policy = &schedule["policy"];
            let policy_object = value_object(policy, "Solar policy")?;
            let mut policy_keys = vec!["basis", "when", "clock", "gapMs", "recovery", "fallback"];
            if policy_object.contains_key("cancelWhen") {
                policy_keys.push("cancelWhen");
            }
            exact_keys(
                policy_object,
                &policy_keys,
                "Solar policy",
                ErrorCode::ManifestMismatch,
            )?;
            let expected_clock = match actual.clock_hold_ms {
                Some(duration_ms) => serde_json::json!({
                    "kind": "hold_trusted", "durationMs": duration_ms, "terminal": "skip"
                }),
                None => serde_json::json!("trusted_only"),
            };
            let expected_fallback = match fallback_time_ms {
                Some(at_ms) => serde_json::json!({
                    "kind": "fixed_time", "atMs": at_ms, "terminal": "skip"
                }),
                None => serde_json::json!("skip"),
            };
            let extended = actual.clock_hold_ms.is_some() || fallback_time_ms.is_some();
            if extended
                && (expected.len() != 1
                    || !manifest["configs"].as_array().is_some_and(Vec::is_empty))
            {
                return Err(mismatch(
                    "signed GFB16 extended policies require one Solar pulse without configs",
                ));
            }
            if !sites.insert(actual.site)
                || schedule["kind"] != "solar"
                || schedule["name"].as_str() != Some(actual.name.as_str())
                || schedule["timezone"].as_str() != Some(timezone.as_str())
                || schedule["latitude"].as_f64() != Some(*latitude)
                || schedule["longitude"].as_f64() != Some(*longitude)
                || schedule["event"].as_str() != ["rise", "set"].get(usize::from(*event)).copied()
                || schedule["offsetMs"].as_i64() != Some(*offset_ms)
                || schedule["configIds"] != serde_json::json!(config_ids)
                || policy["basis"] != "pulse"
                || policy["clock"] != expected_clock
                || policy["gapMs"].as_u64() != Some(actual.gap_ms)
                || policy["recovery"] != "baseline"
                || policy["fallback"] != expected_fallback
                || weekday_mask.is_some()
                || !unified && !config_ids.is_empty()
            {
                return Err(mismatch("Solar descriptor differs from bytecode"));
            }
            let default_cancel = Value::String("false".into());
            for (value, code) in [
                (&policy["when"], &actual.when),
                (
                    policy.get("cancelWhen").unwrap_or(&default_cancel),
                    &actual.cancel,
                ),
            ] {
                if predicate_projection::encode(value, module).as_deref() != Some(code.as_slice()) {
                    return Err(mismatch("Solar predicate differs from bytecode"));
                }
            }
        }
    }
    Ok(())
}

fn verify_daily_window_run_bindings(
    manifest: &Value,
    module: &ghostflow_core::Module,
) -> Result<()> {
    use ghostflow_core::{context_vm::ScheduleDefinition, schedule_vm::PulseDescriptor};
    let mismatch = |message: &str| PortablePackageError {
        code: ErrorCode::ManifestMismatch,
        message: message.into(),
    };
    let unified = module.bytecode_format_version() == 30;
    for field in [
        "configs",
        "signals",
        "providers",
        "calendars",
        "naturalConditions",
        "calendarConditions",
        "objectives",
        "adaptSettings",
        "resources",
    ] {
        if unified && field == "configs" {
            continue;
        }
        if manifest
            .get(field)
            .is_some_and(|value| !value.as_array().is_some_and(Vec::is_empty))
        {
            return Err(mismatch("signed GFB28 requires a standalone Daily profile"));
        }
    }
    if manifest.get("accounting").is_some() {
        return Err(mismatch("signed GFB28 does not admit accounting"));
    }
    let schedules = manifest["schedules"]
        .as_array()
        .ok_or_else(|| mismatch("UTC Daily schedules must be an array"))?;
    let requirements = module
        .schedule_requirements()
        .ok_or_else(|| mismatch("UTC Daily descriptors missing"))?;
    for strategy in &requirements.strategies {
        let entries = schedules.iter().filter(|s| {
            !unified
                || s["kind"] == "daily"
                    && matches!(
                        s["policy"]["basis"]["kind"].as_str(),
                        Some("window" | "run")
                    )
        });
        let descriptors = strategy.schedules.iter().filter(|d| !unified || matches!(d, PulseDescriptor::Context(c) if matches!(c.definition, ScheduleDefinition::UtcDaily { .. })));
        if descriptors.clone().count() != entries.clone().count() {
            return Err(mismatch("UTC Daily schedule count differs from bytecode"));
        }
        for (entry, actual) in entries.zip(descriptors) {
            let PulseDescriptor::Context(actual) = actual else {
                return Err(mismatch("UTC Daily requires a context descriptor"));
            };
            let ScheduleDefinition::UtcDaily {
                at_ms,
                duration_ms,
                run,
                dst_missing,
                dst_repeated,
                weekday_mask,
            } = actual.definition
            else {
                return Err(mismatch("UTC Daily basis differs from bytecode"));
            };
            let mut keys = vec![
                "kind",
                "site",
                "name",
                "timezone",
                "atMs",
                "dstMissing",
                "dstRepeated",
                "policy",
            ];
            if weekday_mask != 0 {
                keys.push("day");
                let day = value_object(&entry["day"], "Daily weekday rule")?;
                exact_keys(
                    day,
                    &["kind", "mask"],
                    "Daily weekday rule",
                    ErrorCode::ManifestMismatch,
                )?;
                if entry["day"]["kind"] != "weekday"
                    || entry["day"]["mask"].as_u64() != Some(u64::from(weekday_mask))
                {
                    return Err(mismatch("Daily weekday mask differs from bytecode"));
                }
            }
            exact_keys(
                value_object(entry, "UTC Daily")?,
                &keys,
                "UTC Daily",
                ErrorCode::ManifestMismatch,
            )?;
            let policy = &entry["policy"];
            let mut policy_keys = vec!["basis", "when", "clock", "gapMs", "recovery", "fallback"];
            let mut basis_keys = vec!["kind", "durationMs"];
            if run {
                policy_keys.push("cancelWhen");
                basis_keys.push("admission");
            }
            exact_keys(
                value_object(policy, "UTC Daily policy")?,
                &policy_keys,
                "UTC Daily policy",
                ErrorCode::ManifestMismatch,
            )?;
            exact_keys(
                value_object(&policy["basis"], "UTC Daily basis")?,
                &basis_keys,
                "UTC Daily basis",
                ErrorCode::ManifestMismatch,
            )?;
            let basis = &policy["basis"];
            if entry["kind"] != "daily"
                || entry["timezone"] != "UTC"
                || entry["site"].as_u64() != Some(u64::from(actual.site))
                || entry["name"] != actual.name.as_str()
                || entry["atMs"].as_u64() != Some(at_ms)
                || entry["dstMissing"] != ["skip", "next_valid"][usize::from(dst_missing)]
                || entry["dstRepeated"]
                    != ["first", "second", "both", "skip"][usize::from(dst_repeated)]
                || predicate_projection::encode(&policy["when"], module).as_deref()
                    != Some(actual.when.as_slice())
                || run
                    && predicate_projection::encode(&policy["cancelWhen"], module).as_deref()
                        != Some(actual.cancel.as_slice())
                || policy["gapMs"].as_u64() != Some(actual.gap_ms)
                || policy["clock"] != "trusted_only"
                || policy["recovery"] != "baseline"
                || policy["fallback"] != "skip"
                || basis["durationMs"].as_u64() != Some(duration_ms)
                || (run
                    && (basis["kind"] != "run"
                        || basis["admission"] != "on_time"
                        || policy.get("cancelWhen").is_none()))
                || (!run && (basis["kind"] != "window" || policy.get("cancelWhen").is_some()))
                || entry.get("dueInput").is_some()
            {
                return Err(mismatch("UTC Daily manifest differs from bytecode"));
            }
        }
    }
    Ok(())
}

fn verify_weekday_daily_bindings(manifest: &Value, module: &ghostflow_core::Module) -> Result<()> {
    use ghostflow_core::schedule_vm::PulseDescriptor;

    let mismatch = |message: &str| PortablePackageError {
        code: ErrorCode::ManifestMismatch,
        message: message.into(),
    };
    if ["configs", "signals"]
        .iter()
        .any(|field| !manifest[field].as_array().is_some_and(Vec::is_empty))
    {
        return Err(mismatch(
            "weekday Daily requires the standalone schedule profile",
        ));
    }
    let schedules = manifest["schedules"]
        .as_array()
        .ok_or_else(|| mismatch("weekday Daily schedules must be an array"))?;
    let requirements = module
        .schedule_requirements()
        .ok_or_else(|| mismatch("weekday Daily descriptors missing"))?;
    for strategy in &requirements.strategies {
        if strategy.schedules.len() != schedules.len() {
            return Err(mismatch(
                "weekday Daily schedule count differs from bytecode",
            ));
        }
        let mut sites = HashSet::new();
        for (schedule, actual) in schedules.iter().zip(&strategy.schedules) {
            let PulseDescriptor::Daily(actual) = actual else {
                return Err(mismatch("weekday Daily requires a Daily descriptor"));
            };
            let schedule_object = value_object(schedule, "weekday Daily schedule")?;
            let mut keys = vec![
                "kind",
                "site",
                "name",
                "timezone",
                "atMs",
                "dstMissing",
                "dstRepeated",
                "policy",
            ];
            if actual.weekday_mask != 0 {
                keys.push("day");
                let day = value_object(&schedule["day"], "weekday selector")?;
                exact_keys(
                    day,
                    &["kind", "mask"],
                    "weekday selector",
                    ErrorCode::ManifestMismatch,
                )?;
                if schedule["day"]["kind"] != "weekday"
                    || schedule["day"]["mask"].as_u64() != Some(u64::from(actual.weekday_mask))
                {
                    return Err(mismatch("weekday mask differs from bytecode"));
                }
            }
            exact_keys(
                schedule_object,
                &keys,
                "weekday Daily schedule",
                ErrorCode::ManifestMismatch,
            )?;
            let policy = &schedule["policy"];
            exact_keys(
                value_object(policy, "Daily policy")?,
                &["basis", "when", "clock", "gapMs", "recovery", "fallback"],
                "Daily policy",
                ErrorCode::ManifestMismatch,
            )?;
            if !sites.insert(actual.site)
                || schedule["kind"] != "daily"
                || schedule["site"].as_u64() != Some(u64::from(actual.site))
                || schedule["name"].as_str() != Some(actual.name.as_str())
                || schedule["timezone"].as_str() != Some(actual.timezone.as_str())
                || schedule["atMs"].as_u64() != Some(actual.at_ms)
                || schedule["dstMissing"].as_str()
                    != ["skip", "next_valid"]
                        .get(usize::from(actual.dst_missing))
                        .copied()
                || schedule["dstRepeated"].as_str()
                    != ["first", "second", "both", "skip"]
                        .get(usize::from(actual.dst_repeated))
                        .copied()
                || policy["basis"] != "pulse"
                || policy["clock"] != "trusted_only"
                || policy["gapMs"].as_u64() != Some(actual.gap_ms)
                || policy["recovery"] != "baseline"
                || policy["fallback"] != "skip"
                || predicate_projection::encode(&policy["when"], module).as_deref()
                    != Some(actual.when.as_slice())
            {
                return Err(mismatch("weekday Daily descriptor differs from bytecode"));
            }
        }
    }
    Ok(())
}

fn verify_calendar_query_bindings(manifest: &Value, module: &ghostflow_core::Module) -> Result<()> {
    use ghostflow_core::{schedule_vm::PulseDescriptor, work_calendar::DaySelector};

    let mismatch = || PortablePackageError {
        code: ErrorCode::ManifestMismatch,
        message: "signed calendar Result differs from bytecode".into(),
    };
    for key in [
        "schedules",
        "signals",
        "providers",
        "naturalConditions",
        "objectives",
        "adaptSettings",
        "resources",
    ] {
        if manifest
            .get(key)
            .is_some_and(|value| !value.as_array().is_some_and(Vec::is_empty))
        {
            return Err(mismatch());
        }
    }
    let conditions = manifest["calendarConditions"]
        .as_array()
        .filter(|v| !v.is_empty())
        .ok_or_else(mismatch)?;
    let calendars = manifest["calendars"]
        .as_array()
        .filter(|v| !v.is_empty())
        .ok_or_else(mismatch)?;
    let requirements = module.schedule_requirements().ok_or_else(mismatch)?;
    for strategy in &requirements.strategies {
        if strategy.schedules.len() != conditions.len() {
            return Err(mismatch());
        }
        for (actual, projection) in strategy.schedules.iter().zip(conditions) {
            let PulseDescriptor::Calendar(actual) = actual else {
                return Err(mismatch());
            };
            let (selector, calendar_type) = match actual.selector {
                DaySelector::Workday => ("workday", "WorkCalendar"),
                DaySelector::Offday => ("offday", "WorkCalendar"),
                DaySelector::Holiday => ("holiday", "HolidayCalendar"),
            };
            let field = |suffix| format!("__gf_calendar_{}_{suffix}", actual.site);
            let expected = serde_json::json!({
                "site": actual.site, "calendar": actual.calendar, "timezone": actual.timezone, "classification": selector,
                "result": {"value":"Bool", "error":"CalendarFault"},
                "projectionInputs": {"ok": field("ok"), "value": field("value"), "fault": field("fault")},
            });
            if *projection != expected
                || calendars
                    .iter()
                    .filter(|item| {
                        **item == serde_json::json!({"name":actual.calendar,"type":calendar_type})
                    })
                    .count()
                    != 1
            {
                return Err(mismatch());
            }
        }
    }
    Ok(())
}

fn verify_civil_range_bindings(manifest: &Value, module: &ghostflow_core::Module) -> Result<()> {
    use ghostflow_core::{context_vm::ScheduleDefinition, schedule_vm::PulseDescriptor};
    let mismatch = |message: &str| PortablePackageError {
        code: ErrorCode::ManifestMismatch,
        message: message.into(),
    };
    if manifest["format"].as_str() != Some("GhostFlow/control-v21") {
        return Err(mismatch("GFB21 requires control-v21"));
    }
    if module.objective_requirements().is_some()
        || module.temporal_requirements().is_some_and(|requirements| {
            requirements
                .strategies
                .iter()
                .any(|strategy| !strategy.windows.is_empty())
        })
        || module.true_for_requirements().is_some_and(|requirements| {
            requirements
                .strategies
                .iter()
                .any(|strategy| !strategy.signals.is_empty())
        })
    {
        return Err(mismatch(
            "signed GFB21 does not admit other executable profiles",
        ));
    }
    for field in [
        "configs",
        "signals",
        "providers",
        "calendars",
        "naturalConditions",
        "calendarConditions",
        "objectives",
        "adaptSettings",
        "resources",
    ] {
        if manifest
            .get(field)
            .is_some_and(|value| !value.as_array().is_some_and(Vec::is_empty))
        {
            return Err(mismatch(
                "signed GFB21 requires immutable civil Range without additional profiles",
            ));
        }
    }
    if manifest.get("accounting").is_some() {
        return Err(mismatch("signed GFB21 does not admit accounting"));
    }
    let expected = manifest["schedules"]
        .as_array()
        .ok_or_else(|| mismatch("civil Range schedules must be an array"))?;
    let requirements = module
        .schedule_requirements()
        .ok_or_else(|| mismatch("civil Range descriptors missing"))?;
    if expected.is_empty() {
        return Err(mismatch("civil Range schedules missing"));
    }
    for strategy in &requirements.strategies {
        if strategy.schedules.len() != expected.len() {
            return Err(mismatch("civil Range schedule count differs from bytecode"));
        }
        let mut sites = HashSet::new();
        for descriptor in &strategy.schedules {
            let PulseDescriptor::Context(actual) = descriptor else {
                return Err(mismatch("civil Range requires context descriptors"));
            };
            let ScheduleDefinition::CivilRange {
                timezone,
                starts_ms,
                duration_ms,
                dst_missing,
                dst_repeated,
            } = &actual.definition
            else {
                return Err(mismatch("civil Range requires immutable IANA descriptors"));
            };
            let schedule = expected
                .iter()
                .find(|value| value["site"].as_u64() == Some(u64::from(actual.site)))
                .ok_or_else(|| mismatch("civil Range site differs from bytecode"))?;
            exact_keys(
                value_object(schedule, "civil Range schedule")?,
                &[
                    "kind",
                    "gridMs",
                    "slots",
                    "site",
                    "name",
                    "timezone",
                    "dstMissing",
                    "dstRepeated",
                    "policy",
                ],
                "civil Range schedule",
                ErrorCode::ManifestMismatch,
            )?;
            let policy = &schedule["policy"];
            let policy_object = value_object(policy, "civil Range policy")?;
            let mut policy_keys = vec!["basis", "when", "clock", "gapMs", "recovery", "fallback"];
            if policy_object.contains_key("cancelWhen") {
                policy_keys.push("cancelWhen");
            }
            exact_keys(
                policy_object,
                &policy_keys,
                "civil Range policy",
                ErrorCode::ManifestMismatch,
            )?;
            exact_keys(
                value_object(&policy["basis"], "civil Range basis")?,
                &["kind", "durationMs"],
                "civil Range basis",
                ErrorCode::ManifestMismatch,
            )?;
            let slots = schedule["slots"]
                .as_array()
                .ok_or_else(|| mismatch("civil Range slots missing"))?;
            let missing = ["skip", "next_valid"][usize::from(*dst_missing)];
            let repeated = ["first", "second", "both", "skip"][usize::from(*dst_repeated)];
            if !sites.insert(actual.site)
                || schedule["kind"].as_str() != Some("daily-slots")
                || schedule["gridMs"].as_u64() != Some(900_000)
                || schedule["name"].as_str() != Some(actual.name.as_str())
                || schedule["timezone"].as_str() != Some(timezone.as_str())
                || schedule["dstMissing"].as_str() != Some(missing)
                || schedule["dstRepeated"].as_str() != Some(repeated)
                || slots.len() != starts_ms.len()
                || slots
                    .iter()
                    .zip(starts_ms)
                    .any(|(slot, start)| slot.as_u64() != Some(start / 60_000))
                || policy["basis"]["kind"].as_str() != Some("range")
                || policy["basis"]["durationMs"].as_u64() != Some(*duration_ms)
                || policy["clock"].as_str() != Some("trusted_only")
                || policy["gapMs"].as_u64() != Some(actual.gap_ms)
                || policy["recovery"].as_str() != Some("baseline")
                || policy["fallback"].as_str() != Some("skip")
                || actual.clock_hold_ms.is_some()
            {
                return Err(mismatch("civil Range descriptor differs from bytecode"));
            }
            // Re-encode the signed owner IR; never evaluate predicates here.
            for (key, code, default) in [
                ("when", &actual.when, None),
                ("cancelWhen", &actual.cancel, Some("false")),
            ] {
                let default_value = default.map(|value| Value::String(value.into()));
                let projection = policy.get(key).or(default_value.as_ref());
                if projection
                    .and_then(|value| predicate_projection::encode(value, module))
                    .as_deref()
                    != Some(code.as_slice())
                {
                    return Err(mismatch(
                        "civil Range predicate projection differs from bytecode",
                    ));
                }
            }
        }
    }
    Ok(())
}

fn required_runtime_features(manifest: &Value) -> Result<bool> {
    let Some(value) = manifest.get("requiredRuntimeFeatures") else {
        return Ok(false);
    };
    let features = value.as_array().ok_or_else(|| PortablePackageError {
        code: ErrorCode::ManifestMismatch,
        message: "manifest.requiredRuntimeFeatures must be a non-empty bounded array".into(),
    })?;
    if features.is_empty() || features.len() > 8 {
        return fail(
            ErrorCode::ManifestMismatch,
            "manifest.requiredRuntimeFeatures must be a non-empty bounded array",
        );
    }
    let mut seen = HashSet::new();
    for feature in features {
        let Some(feature) = feature.as_str().filter(|feature| !feature.is_empty()) else {
            return fail(
                ErrorCode::ManifestMismatch,
                "manifest.requiredRuntimeFeatures entries must be non-empty strings",
            );
        };
        if !seen.insert(feature) {
            return fail(
                ErrorCode::ManifestMismatch,
                format!("duplicate required runtime feature {feature}"),
            );
        }
        if feature != "percent-range-v1" {
            return fail(
                ErrorCode::ManifestMismatch,
                format!("unsupported required runtime feature {feature}"),
            );
        }
    }
    Ok(true)
}

fn verify_manifest(
    manifest: &Value,
    descriptor_format: &str,
    bytecode_sha256: &str,
    identity: &[Capability],
) -> Result<()> {
    let object = value_object(manifest, "manifest")?;
    let mut keys = vec![
        "format",
        "name",
        "inputs",
        "outputs",
        "sensors",
        "schedules",
        "timers",
        "signals",
        "configs",
        "bytecodeSha256",
    ];
    if object.contains_key("adaptPolicy") || object.contains_key("strategies") {
        keys.extend(["adaptPolicy", "strategies"]);
    }
    if object.contains_key("lifecycle") {
        keys.push("lifecycle");
    }
    if object.contains_key("requiredRuntimeFeatures") {
        keys.push("requiredRuntimeFeatures");
    }
    if object["format"].as_str() == Some("GhostFlow/control-v22")
        || object["format"] == "GhostFlow/control-v30" && object.contains_key("outputObservations")
    {
        keys.push("outputObservations");
    }
    if object.contains_key("monitoring") {
        keys.push("monitoring");
    }
    if object["format"].as_str() == Some("GhostFlow/control-v29")
        || object["format"] == "GhostFlow/control-v30" && object.contains_key("rollingOutput")
    {
        keys.push("rollingOutput");
    }
    if object["format"].as_str() == Some("GhostFlow/control-v26")
        || object["format"] == "GhostFlow/control-v30" && object.contains_key("weekdayConditions")
    {
        keys.push("weekdayConditions");
    }
    if matches!(
        object["format"].as_str(),
        Some(
            "GhostFlow/control-v15"
                | "GhostFlow/control-v18"
                | "GhostFlow/control-v21"
                | "GhostFlow/control-v26"
        )
    ) {
        for field in [
            "providers",
            "calendars",
            "naturalConditions",
            "calendarConditions",
            "objectives",
            "adaptSettings",
            "resources",
        ] {
            if object.contains_key(field) {
                keys.push(field);
            }
        }
    }
    exact_keys(object, &keys, "manifest", ErrorCode::ManifestMismatch)?;
    required_runtime_features(manifest)?;
    verify_output_observation_descriptors(manifest)?;
    verify_monitoring_plan(manifest)?;
    let format = object["format"]
        .as_str()
        .ok_or_else(|| PortablePackageError {
            code: ErrorCode::ManifestMismatch,
            message: "manifest.format must be a string".into(),
        })?;
    if format != descriptor_format {
        return fail(
            ErrorCode::ManifestMismatch,
            "manifest format does not match descriptor",
        );
    }
    require_ghost_name(
        object["name"]
            .as_str()
            .ok_or_else(|| PortablePackageError {
                code: ErrorCode::ManifestMismatch,
                message: "manifest.name must be a string".into(),
            })?,
        "manifest.name",
    )?;
    if object["bytecodeSha256"].as_str() != Some(bytecode_sha256) {
        return fail(
            ErrorCode::ManifestMismatch,
            "manifest bytecodeSha256 does not match GFB1",
        );
    }
    for field in [
        "inputs",
        "outputs",
        "sensors",
        "schedules",
        "timers",
        "signals",
        "configs",
    ] {
        if !object[field].is_array() {
            return fail(
                ErrorCode::ManifestMismatch,
                format!("manifest.{field} must be an array"),
            );
        }
    }
    // Existing timer clock inputs may be shared. New fault inputs must be
    // distinct from every public/generated input and from each other.
    let mut generated_names = HashSet::new();
    for (field, keys) in [
        ("inputs", &["name"][..]),
        ("sensors", &["valueInput", "okInput"][..]),
        ("signals", &["valueInput", "okInput"][..]),
        ("schedules", &["dueInput"][..]),
        ("timers", &["clockInput", "state"][..]),
    ] {
        for descriptor in object[field].as_array().unwrap() {
            for key in keys {
                if let Some(name) = descriptor.get(*key).and_then(Value::as_str) {
                    generated_names.insert(name.to_owned());
                }
            }
        }
    }
    for (field, prefix) in [("sensors", "sensor"), ("signals", "signal")] {
        for (index, descriptor) in object[field].as_array().unwrap().iter().enumerate() {
            if field == "signals"
                && matches!(
                    descriptor.get("kind").and_then(Value::as_str),
                    Some("debounce" | "hold-last" | "window")
                )
            {
                continue;
            }
            let label = format!("manifest.{field}[{index}]");
            let descriptor = value_object(descriptor, &label)?;
            let name = descriptor
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| PortablePackageError {
                    code: ErrorCode::ManifestMismatch,
                    message: format!("{label}.name must be a string"),
                })?;
            require_ghost_name(name, &format!("{label}.name"))?;
            let expected = format!("__gf_{prefix}_fault_{name}");
            if descriptor.get("faultInput").and_then(Value::as_str) != Some(expected.as_str())
                || !generated_names.insert(expected)
            {
                return fail(
                    ErrorCode::ManifestMismatch,
                    format!("{label}.faultInput must be its unique generated fault input"),
                );
            }
        }
    }
    verify_debounce_descriptors(object, &mut generated_names)?;
    let mut expected = BTreeSet::<Capability>::new();
    let lifecycle_inputs: HashSet<&str> = object
        .get("lifecycle")
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|lifecycle| {
            ["restartReasonInput", "restartEventInput"]
                .into_iter()
                .filter_map(|key| lifecycle.get(key).and_then(Value::as_str))
        })
        .collect();
    for (field, kind) in [("inputs", "input"), ("outputs", "actuator")] {
        let mut names = HashSet::new();
        let ports = object[field]
            .as_array()
            .ok_or_else(|| PortablePackageError {
                code: ErrorCode::ManifestMismatch,
                message: format!("manifest.{field} must be an array"),
            })?;
        for (index, port) in ports.iter().enumerate() {
            let port = value_object(port, &format!("manifest.{field}[{index}]"))?;
            let quantity = port
                .get("type")
                .and_then(Value::as_str)
                .and_then(canonical_quantity_unit)
                .is_some();
            exact_keys(
                port,
                if quantity {
                    &["name", "type", "canonicalUnit"]
                } else {
                    &["name", "type"]
                },
                &format!("manifest.{field}[{index}]"),
                ErrorCode::ManifestMismatch,
            )?;
            let name = port["name"].as_str().ok_or_else(|| PortablePackageError {
                code: ErrorCode::ManifestMismatch,
                message: format!("manifest.{field}[{index}].name must be a string"),
            })?;
            require_ghost_name(name, &format!("manifest.{field}[{index}].name"))?;
            if !names.insert(name.to_owned()) {
                return fail(
                    ErrorCode::ManifestMismatch,
                    format!("duplicate manifest {field} {name}"),
                );
            }
            let value_type = manifest_capability_type(
                port["type"].as_str().ok_or_else(|| PortablePackageError {
                    code: ErrorCode::ManifestMismatch,
                    message: format!("manifest.{field}[{index}].type must be a string"),
                })?,
                &format!("manifest.{field}[{index}].type"),
            )?;
            manifest_canonical_unit(port, &format!("manifest.{field}[{index}]"))?;
            if field == "inputs" && lifecycle_inputs.contains(name) {
                continue;
            }
            expected.insert(Capability {
                kind: kind.into(),
                name: name.into(),
                value_type: value_type.into(),
            });
        }
    }
    let sensors = object["sensors"]
        .as_array()
        .ok_or_else(|| PortablePackageError {
            code: ErrorCode::ManifestMismatch,
            message: "manifest.sensors must be an array".into(),
        })?;
    let mut sensor_names = HashSet::new();
    for (index, sensor) in sensors.iter().enumerate() {
        let sensor = value_object(sensor, &format!("manifest.sensors[{index}]"))?;
        verify_sensor_conditioning(sensor, &format!("manifest.sensors[{index}]"))?;
        manifest_canonical_unit(sensor, &format!("manifest.sensors[{index}]"))?;
        let name =
            sensor
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| PortablePackageError {
                    code: ErrorCode::ManifestMismatch,
                    message: format!("manifest.sensors[{index}].name must be a string"),
                })?;
        let value_type =
            sensor
                .get("type")
                .and_then(Value::as_str)
                .ok_or_else(|| PortablePackageError {
                    code: ErrorCode::ManifestMismatch,
                    message: format!("manifest.sensors[{index}].type must be a string"),
                })?;
        require_ghost_name(name, &format!("manifest.sensors[{index}].name"))?;
        if !sensor_names.insert(name) {
            return fail(ErrorCode::ManifestMismatch, "duplicate sensor name");
        }
        let value_type =
            manifest_capability_type(value_type, &format!("manifest.sensors[{index}].type"))?;
        if sensor.get("optional") != Some(&Value::Bool(true)) {
            expected.insert(Capability {
                kind: "sensor".into(),
                name: name.into(),
                value_type: value_type.into(),
            });
        }
    }
    for (index, config) in object["configs"].as_array().unwrap().iter().enumerate() {
        let label = format!("manifest.configs[{index}]");
        let config = value_object(config, &label)?;
        manifest_canonical_unit(config, &label)?;
        if config.get("type").and_then(Value::as_str) == Some("Int") {
            let integer = |value: Option<&Value>| -> Option<i64> {
                let value = value?.as_f64()?;
                (value.fract() == 0.0 && (-2147483648.0..=2147483647.0).contains(&value))
                    .then_some(value as i64)
            };
            let Some(value) = integer(config.get("value")) else {
                return fail(
                    ErrorCode::ManifestMismatch,
                    format!("{label}.value is outside the Int range"),
                );
            };
            if let Some(settings) = config.get("settings") {
                let settings = value_object(settings, &format!("{label}.settings"))?;
                let allowed = ["min", "max", "step", "access", "apply", "label"];
                if settings.keys().any(|key| !allowed.contains(&key.as_str()))
                    || !matches!(
                        settings.get("access").and_then(Value::as_str),
                        Some("operator" | "designer")
                    )
                    || settings
                        .get("apply")
                        .is_some_and(|value| value.as_str() != Some("stopped"))
                    || settings.get("label").is_some_and(|value| {
                        !value.as_str().is_some_and(|label| {
                            // Match the compiler/JS descriptor's UTF-16 length bound.
                            !label.is_empty() && label.encode_utf16().count() <= 128
                        })
                    })
                {
                    return fail(
                        ErrorCode::ManifestMismatch,
                        format!("{label}.settings has invalid Int metadata"),
                    );
                }
                let valid = match (
                    integer(settings.get("min")),
                    integer(settings.get("max")),
                    integer(settings.get("step")),
                ) {
                    (Some(min), Some(max), Some(step)) => {
                        // i64 retains the full 4294967295-wide i32 difference.
                        // A quotient tolerance would admit 1 on a MAX_INT grid.
                        min <= value
                            && value <= max
                            && step > 0
                            && (value - min) % step == 0
                            && (max - min) % step == 0
                    }
                    _ => false,
                };
                if !valid {
                    return fail(
                        ErrorCode::ManifestMismatch,
                        format!("{label}.settings does not match the Int range and exact step"),
                    );
                }
            }
        }
        let maximum = match config.get("type").and_then(Value::as_str) {
            Some("Date") => Some(2932896_f64),
            Some("TimeOfDay") => Some(86399999_f64),
            Some("DateTime") => Some(253402300799999_f64),
            _ => None,
        };
        if let Some(maximum) = maximum {
            let in_range = |value: f64| {
                value.is_finite() && value.fract() == 0.0 && (0.0..=maximum).contains(&value)
            };
            let value = config.get("value").and_then(Value::as_f64);
            if !value.is_some_and(in_range) {
                return fail(
                    ErrorCode::ManifestMismatch,
                    format!("{label}.value is outside its time type range"),
                );
            }
            if let Some(settings) = config.get("settings") {
                let settings = value_object(settings, &format!("{label}.settings"))?;
                let date = config.get("type").and_then(Value::as_str) == Some("Date");
                let step_type = if date { "Int" } else { "Duration" };
                let step_maximum = if date {
                    2147483647_f64
                } else {
                    9007199254740991_f64
                };
                let min = settings.get("min").and_then(Value::as_f64);
                let max = settings.get("max").and_then(Value::as_f64);
                let step = settings.get("step").and_then(Value::as_f64);
                let valid = match (min, max, step) {
                    (Some(min), Some(max), Some(step)) => {
                        in_range(min)
                            && in_range(max)
                            && min <= value.unwrap()
                            && value.unwrap() <= max
                            && step.is_finite()
                            && step.fract() == 0.0
                            && step > 0.0
                            && step <= step_maximum
                            && (value.unwrap() - min) % step == 0.0
                            && (max - min) % step == 0.0
                            && settings.get("stepType").and_then(Value::as_str) == Some(step_type)
                    }
                    _ => false,
                };
                if !valid {
                    return fail(
                        ErrorCode::ManifestMismatch,
                        format!("{label}.settings does not match its time type range and step"),
                    );
                }
            }
        }
    }
    let actual = identity.iter().cloned().collect::<BTreeSet<_>>();
    if expected != actual {
        return fail(
            ErrorCode::CapabilityManifestMismatch,
            "manifest inputs, required sensors, outputs and signed capabilities must match exactly",
        );
    }
    Ok(())
}

fn verify_source_map(
    source_map: &Value,
    source: &SourceWire,
    source_text: &str,
    source_sha256: &str,
    bytecode_sha256: &str,
) -> Result<()> {
    let object = value_object(source_map, "sourceMap")?;
    exact_keys(
        object,
        &[
            "format",
            "bytecodeSha256",
            "sourceDocument",
            "nodes",
            "lines",
            "traceMetadata",
        ],
        "sourceMap",
        ErrorCode::SourceMapMismatch,
    )?;
    if object["format"].as_str() != Some(SOURCE_MAP_FORMAT)
        || object["bytecodeSha256"].as_str() != Some(bytecode_sha256)
    {
        return fail(
            ErrorCode::SourceMapMismatch,
            "source map format or GFB1 digest does not match package",
        );
    }
    let document = value_object(&object["sourceDocument"], "sourceMap.sourceDocument")?;
    exact_keys(
        document,
        &["format", "kind", "filename", "text", "sha256"],
        "sourceMap.sourceDocument",
        ErrorCode::SourceMapMismatch,
    )?;
    if document["format"].as_str() != Some(SOURCE_FORMAT)
        || document["kind"].as_str() != Some("literate")
        || document["filename"].as_str() != Some(source.filename.as_str())
        || document["sha256"].as_str() != Some(source_sha256)
        || document["text"].as_str() != Some(source_text)
    {
        return fail(
            ErrorCode::SourceMapMismatch,
            "source map document does not match the authoritative literate source",
        );
    }
    if !object["nodes"].is_array() || !(object["lines"].is_null() || object["lines"].is_array()) {
        return fail(
            ErrorCode::SourceMapMismatch,
            "source map nodes/lines have an unsupported shape",
        );
    }
    Ok(())
}

fn require_profile_identifier(value: &str, label: &str) -> Result<()> {
    require_identifier(value, label)
}

fn validate_supported_profile(values: &[String], label: &str) -> Result<()> {
    if values.is_empty() {
        return fail(
            ErrorCode::InvalidVerifierOptions,
            format!("{label} must be a non-empty array"),
        );
    }
    for (index, value) in values.iter().enumerate() {
        require_identifier(value, &format!("{label}[{index}]"))?;
    }
    Ok(())
}

/// Verify exact canonical package transport bytes and return detached artifacts.
///
/// This first native slice checks source-map envelope and source linkage. Deep
/// compiler-owned trace metadata semantics remain the responsibility of the
/// existing common verifier that the trusted package signer invokes during its
/// deterministic build replay.
pub fn verify_portable_package(
    transport: &[u8],
    profile: &VerificationProfile<'_>,
) -> Result<VerifiedPackage> {
    verify_portable_package_with_signature_policy(transport, profile, SignaturePolicy::Enforce)
}

/// Development opt-out affects publisher authentication only. All package,
/// compatibility and target-loader checks use the same verifier as strict mode.
pub fn verify_portable_package_with_signature_policy(
    transport: &[u8],
    profile: &VerificationProfile<'_>,
    signature_policy: SignaturePolicy,
) -> Result<VerifiedPackage> {
    let root = parse_canonical_transport(transport, profile.limits)?;
    let envelope: Envelope = parse_wire(root, "package")?;
    if envelope.format != PACKAGE_FORMAT {
        return fail(
            ErrorCode::UnsupportedPackageFormat,
            "package format is unsupported",
        );
    }
    require_digest(&envelope.payload_sha256, "package.payloadSha256")?;
    if (signature_policy == SignaturePolicy::Enforce && envelope.signatures.is_empty())
        || envelope.signatures.len() > profile.limits.max_signatures
    {
        return fail(
            ErrorCode::SignatureCount,
            "package signatures must contain 1 to the configured maximum",
        );
    }
    let payload_bytes = canonical_json(&envelope.payload, profile.limits)?;
    if payload_bytes.len() > profile.limits.max_signed_payload_bytes {
        return fail(
            ErrorCode::PackageTooLarge,
            "signed payload exceeds the configured limit",
        );
    }
    if sha256_hex(&payload_bytes) != envelope.payload_sha256 {
        return fail(
            ErrorCode::DigestMismatch,
            "package payload SHA-256 does not match canonical payload bytes",
        );
    }
    let payload: PayloadWire = parse_wire(envelope.payload, "payload")?;
    if payload.format != PAYLOAD_FORMAT {
        return fail(
            ErrorCode::UnsupportedPayloadFormat,
            "payload format is unsupported",
        );
    }

    let identity = PackageIdentity {
        compiler_revision: payload.identity.compiler_revision,
        runtime_semantics: payload.identity.runtime_semantics,
        runtime_abi: payload.identity.runtime_abi,
        required_capabilities: normalize_capabilities(
            payload.identity.required_capabilities,
            "identity.requiredCapabilities",
            true,
            profile.limits,
        )?,
        binding_revision: payload.identity.binding_revision,
    };
    require_profile_identifier(&identity.compiler_revision, "identity.compilerRevision")?;
    require_profile_identifier(&identity.runtime_semantics, "identity.runtimeSemantics")?;
    require_profile_identifier(&identity.runtime_abi, "identity.runtimeAbi")?;
    require_profile_identifier(&identity.binding_revision, "identity.bindingRevision")?;

    let accepted_key_ids = match signature_policy {
        SignaturePolicy::Enforce => {
            verify_signatures(&envelope.signatures, &payload_bytes, profile)?
        }
        SignaturePolicy::DevelopmentBypass => {
            let mut seen = HashSet::new();
            for signature in &envelope.signatures {
                if signature_bytes(signature, &mut seen)?.len() != 64 {
                    return fail(
                        ErrorCode::InvalidSchema,
                        "Ed25519 signature must be 64 bytes",
                    );
                }
            }
            Vec::new()
        }
    };
    require_identifier(
        profile.expected_compiler_revision,
        "expectedCompilerRevision",
    )?;
    validate_supported_profile(
        profile.supported_runtime_semantics,
        "supportedRuntimeSemantics",
    )?;
    validate_supported_profile(profile.supported_runtime_abis, "supportedRuntimeAbis")?;
    require_identifier(profile.expected_binding_revision, "expectedBindingRevision")?;
    validate_supported_profile(
        profile.supported_manifest_formats,
        "supportedManifestFormats",
    )?;
    // Authenticated GFB30 binds semantics, ABI, features and exact bytes below.
    // The producer revision is provenance, not an execution requirement.
    if (payload.manifest.format != "GhostFlow/control-v30" || accepted_key_ids.is_empty())
        && identity.compiler_revision != profile.expected_compiler_revision
    {
        return fail(
            ErrorCode::CompilerRevisionMismatch,
            "package compiler revision does not match selected compiler release",
        );
    }
    if !profile
        .supported_runtime_semantics
        .iter()
        .any(|item| item == &identity.runtime_semantics)
    {
        return fail(
            ErrorCode::UnsupportedRuntimeSemantics,
            "package runtime semantics are unsupported",
        );
    }
    if !profile
        .supported_runtime_abis
        .iter()
        .any(|item| item == &identity.runtime_abi)
    {
        return fail(
            ErrorCode::UnsupportedRuntimeAbi,
            "package runtime ABI is unsupported",
        );
    }
    if identity.binding_revision != profile.expected_binding_revision {
        return fail(
            ErrorCode::BindingRevisionMismatch,
            "package binding revision does not match installation binding",
        );
    }
    if !profile
        .supported_manifest_formats
        .iter()
        .any(|item| item == &payload.manifest.format)
    {
        return fail(
            ErrorCode::UnsupportedManifestFormat,
            "package manifest format is unsupported",
        );
    }
    let available = normalize_capabilities(
        profile
            .available_capabilities
            .iter()
            .map(|capability| CapabilityWire {
                kind: capability.kind.clone(),
                name: capability.name.clone(),
                value_type: capability.value_type.clone(),
            })
            .collect(),
        "availableCapabilities",
        false,
        profile.limits,
    )?;
    let available = available.into_iter().collect::<BTreeSet<_>>();
    if let Some(missing) = identity
        .required_capabilities
        .iter()
        .find(|capability| !available.contains(*capability))
    {
        return fail(
            ErrorCode::MissingCapability,
            format!(
                "missing required capability {}:{}:{}",
                missing.kind, missing.name, missing.value_type
            ),
        );
    }

    verify_descriptor(
        &payload.source.format,
        SOURCE_FORMAT,
        ErrorCode::NoncanonicalSource,
        "payload source format",
    )?;
    if payload.source.kind != "literate" || payload.source.media_type != SOURCE_MEDIA_TYPE {
        return fail(
            ErrorCode::NoncanonicalSource,
            "payload source must be GhostFlow literate Markdown",
        );
    }
    require_source_filename(&payload.source.filename, "payload.source.filename")?;
    require_digest(&payload.source.sha256, "payload.source.sha256")?;
    if payload.bytecode.format != "GFB1" {
        return fail(
            ErrorCode::InvalidBytecodeFormat,
            "payload bytecode format must be GFB1",
        );
    }
    if !matches!(
        payload.bytecode.version.as_str(),
        "1" | "2"
            | "3"
            | "4"
            | "11"
            | "16"
            | "18"
            | "19"
            | "20"
            | "21"
            | "22"
            | "26"
            | "27"
            | "28"
            | "29"
            | "30"
    ) {
        return fail(
            ErrorCode::UnsupportedBytecodeVersion,
            "unsupported payload bytecode version",
        );
    }
    require_digest(&payload.bytecode.sha256, "payload.bytecode.sha256")?;
    require_identifier(&payload.manifest.format, "payload.manifest.format")?;
    require_digest(&payload.manifest.sha256, "payload.manifest.sha256")?;
    if payload.source_map.format != SOURCE_MAP_FORMAT {
        return fail(
            ErrorCode::UnsupportedSourceMapFormat,
            "payload source map format is unsupported",
        );
    }
    require_digest(&payload.source_map.sha256, "payload.sourceMap.sha256")?;

    let source_bytes = decode_base64(
        &payload.source.content_base64,
        "payload.source.contentBase64",
        profile.limits.max_artifact_bytes,
    )?;
    let bytecode = decode_base64(
        &payload.bytecode.content_base64,
        "payload.bytecode.contentBase64",
        profile.limits.max_artifact_bytes,
    )?;
    let manifest_bytes = decode_base64(
        &payload.manifest.content_base64,
        "payload.manifest.contentBase64",
        profile.limits.max_artifact_bytes,
    )?;
    let source_map_bytes = decode_base64(
        &payload.source_map.content_base64,
        "payload.sourceMap.contentBase64",
        profile.limits.max_artifact_bytes,
    )?;
    let source_sha256 = sha256_hex(&source_bytes);
    let bytecode_sha256 = sha256_hex(&bytecode);
    if source_sha256 != payload.source.sha256 {
        return fail(
            ErrorCode::SourceDigestMismatch,
            "source SHA-256 does not match content",
        );
    }
    if bytecode_sha256 != payload.bytecode.sha256 {
        return fail(
            ErrorCode::BytecodeDigestMismatch,
            "GFB1 SHA-256 does not match content",
        );
    }
    if sha256_hex(&manifest_bytes) != payload.manifest.sha256 {
        return fail(
            ErrorCode::ManifestDigestMismatch,
            "manifest SHA-256 does not match content",
        );
    }
    if sha256_hex(&source_map_bytes) != payload.source_map.sha256 {
        return fail(
            ErrorCode::SourceMapDigestMismatch,
            "source map SHA-256 does not match content",
        );
    }
    // Reject cross-profile substitutions before interpreting the inner schedule layout.
    if (payload.bytecode.version == "19") != (payload.manifest.format == "GhostFlow/control-v19")
        || (payload.bytecode.version == "20")
            != (payload.manifest.format == "GhostFlow/control-v20")
    {
        return fail(
            ErrorCode::ManifestMismatch,
            "live Range requires matching bytecode and manifest versions",
        );
    }
    let bytecode_version = validate_gfb1(&bytecode)?;
    if bytecode_version.to_string() != payload.bytecode.version {
        return fail(
            ErrorCode::BytecodeVersionMismatch,
            "payload bytecode version does not match its GFB header",
        );
    }
    let rolling = if bytecode_version == 29 {
        use ghostflow_core::rolling_output_policy::RollingOutputPolicyDescriptor;
        Some(
            RollingOutputPolicyDescriptor::inspect(&bytecode).map_err(|error| {
                PortablePackageError {
                    code: ErrorCode::BytecodeRejected,
                    message: format!(
                        "mandatory rolling output artifact validation failed: {error}"
                    ),
                }
            })?,
        )
    } else {
        None
    };
    if rolling.is_some() != (payload.manifest.format == "GhostFlow/control-v29")
        || rolling.is_some() != (identity.runtime_abi == "GhostFlow/rolling-output-owner-abi-v1")
    {
        return fail(
            ErrorCode::ManifestMismatch,
            "GFB29 requires its mandatory rolling owner ABI and manifest",
        );
    }
    let core_bytecode = if rolling.is_some() {
        // The policy inspector has already validated the inner length.
        let size = u32::from_le_bytes(bytecode[6..10].try_into().unwrap()) as usize;
        &bytecode[10..10 + size]
    } else {
        &bytecode
    };
    let module =
        ghostflow_core::Module::load(core_bytecode).map_err(|error| PortablePackageError {
            code: ErrorCode::BytecodeRejected,
            message: format!("native artifact validation failed: {error}"),
        })?;
    let profile_version = module.bytecode_format_version();
    if !matches!(profile_version, 1..=4 | 11 | 16 | 18..=21 | 26..=28 | 30)
        || (matches!(profile_version, 16 | 19 | 20) && bytecode_version != profile_version)
    {
        return fail(
            ErrorCode::UnsupportedBytecodeVersion,
            "unsupported lifecycle base profile",
        );
    }
    let unified = profile_version == 30;
    if unified && identity.runtime_semantics != "GhostFlow/runtime-semantics-v1" {
        return fail(
            ErrorCode::UnsupportedRuntimeSemantics,
            "GFB30 requires runtime semantics v1",
        );
    }
    if unified != (payload.manifest.format == "GhostFlow/control-v30")
        || unified != (bytecode_version == 30)
        || (unified
            && identity.runtime_abi
                != if module.output_budget().is_some() {
                    "GhostFlow/unified-budget-v1"
                } else {
                    "GhostFlow/unified-scan-v1"
                })
        || (!unified && identity.runtime_abi.starts_with("GhostFlow/unified-"))
        || (profile_version == 11) != (payload.manifest.format == "GhostFlow/control-v10")
        || (profile_version == 16) != (payload.manifest.format == "GhostFlow/control-v15")
        || (profile_version == 18) != (payload.manifest.format == "GhostFlow/control-v18")
        || (profile_version == 26) != (payload.manifest.format == "GhostFlow/control-v26")
        || (profile_version == 27) != (payload.manifest.format == "GhostFlow/control-v27")
        || (profile_version == 28) != (payload.manifest.format == "GhostFlow/control-v28")
        || matches!(profile_version, 11 | 16 | 18..=21 | 26 | 28)
            != (identity.runtime_abi == "GhostFlow/context-scan-abi-v5")
    {
        return fail(
            ErrorCode::ManifestMismatch,
            "context bytecode requires its matching manifest and context-scan-abi-v5",
        );
    }
    let source_text = String::from_utf8(source_bytes).map_err(|_| PortablePackageError {
        code: ErrorCode::InvalidUtf8,
        message: "source must be well-formed UTF-8".into(),
    })?;
    let manifest = parse_embedded_canonical_json(&manifest_bytes, "manifest", profile.limits)?;
    let source_map = parse_embedded_canonical_json(&source_map_bytes, "sourceMap", profile.limits)?;
    verify_lifecycle_manifest(&manifest, &module)?;
    verify_manifest(
        &manifest,
        &payload.manifest.format,
        &bytecode_sha256,
        &identity.required_capabilities,
    )?;
    if unified && module.output_budget().is_some() != manifest.get("rollingOutput").is_some() {
        return fail(
            ErrorCode::ManifestMismatch,
            "GFB30 budget requirement mismatch",
        );
    }
    if let Some(policy) = rolling.as_ref().or_else(|| module.output_budget()) {
        let expected = serde_json::json!({
            "resource": policy.resource, "output": policy.output, "stage": "applied",
            "windowMs": policy.window_ms, "limitMs": policy.limit_ms, "reserveMs": policy.reserve_ms,
        });
        if manifest.get("rollingOutput") != Some(&expected)
            || !unified
                && manifest["outputs"]
                    != serde_json::json!([{ "name": expected["output"], "type": "Bool" }])
        {
            return fail(
                ErrorCode::ManifestMismatch,
                "rolling output policy differs from the GFB29 descriptor",
            );
        }
    }
    let declared_percent_range = required_runtime_features(&manifest)?;
    let actual_percent_range =
        module
            .requires_percent_range_v1()
            .map_err(|error| PortablePackageError {
                code: ErrorCode::BytecodeRejected,
                message: format!("native artifact feature validation failed: {error}"),
            })?;
    if declared_percent_range != actual_percent_range {
        return fail(
            ErrorCode::ManifestMismatch,
            "manifest.requiredRuntimeFeatures does not match verified GFB instructions",
        );
    }
    if declared_percent_range
        && !profile
            .supported_runtime_features
            .iter()
            .any(|feature| feature == "percent-range-v1")
    {
        return fail(
            ErrorCode::UnsupportedRuntimeFeature,
            "target does not support runtime feature percent-range-v1",
        );
    }
    verify_output_observation_bindings(&manifest, &module, &identity.runtime_abi)?;
    let has_schedule = |kind: &str| {
        unified
            && manifest["schedules"]
                .as_array()
                .is_some_and(|s| s.iter().any(|entry| entry["kind"] == kind))
    };
    if profile_version == 16 || has_schedule("solar") {
        verify_solar_bindings(&manifest, &module)?;
    }
    if profile_version == 18 {
        verify_calendar_query_bindings(&manifest, &module)?;
    }
    if profile_version == 21 {
        verify_civil_range_bindings(&manifest, &module)?;
    }
    if profile_version == 27 {
        verify_weekday_daily_bindings(&manifest, &module)?;
    }
    if profile_version == 28 || has_schedule("daily") {
        verify_daily_window_run_bindings(&manifest, &module)?;
    }
    verify_adapt_bindings(&manifest, &module)?;
    verify_debounce_bindings(&manifest, &module)?;
    verify_source_map(
        &source_map,
        &payload.source,
        &source_text,
        &source_sha256,
        &bytecode_sha256,
    )?;
    let context = TargetLoaderContext {
        manifest: &manifest,
        source_map: &source_map,
        identity: &identity,
    };
    let loader_result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        profile.target_loader.accept(&bytecode, &context)
    }));
    match loader_result {
        Err(_) => {
            return fail(
                ErrorCode::BytecodeRejected,
                "target GFB1 loader panicked while validating the package",
            )
        }
        Ok(Ok(true)) => {}
        Ok(Ok(false)) => {
            return fail(
                ErrorCode::BytecodeRejected,
                "target GFB1 loader did not explicitly accept the package",
            )
        }
        Ok(Err(error)) => {
            return fail(
                ErrorCode::BytecodeRejected,
                format!("target GFB1 loader rejected the package: {error}"),
            )
        }
    }
    Ok(VerifiedPackage {
        package_format: PACKAGE_FORMAT,
        payload_sha256: envelope.payload_sha256,
        accepted_key_ids,
        signature_authentication: match signature_policy {
            SignaturePolicy::Enforce => SignatureAuthentication::Authenticated,
            SignaturePolicy::DevelopmentBypass => SignatureAuthentication::DevelopmentBypass,
        },
        source: VerifiedSource {
            filename: payload.source.filename,
            text: source_text,
            sha256: source_sha256,
        },
        manifest,
        source_map,
        identity,
        bytecode,
        bytecode_sha256,
    })
}

fn verify_descriptor(actual: &str, expected: &str, code: ErrorCode, label: &str) -> Result<()> {
    if actual == expected {
        Ok(())
    } else {
        fail(code, format!("{label} is unsupported"))
    }
}

fn parse_embedded_canonical_json(
    bytes: &[u8],
    label: &str,
    limits: VerifierLimits,
) -> Result<Value> {
    let text = std::str::from_utf8(bytes).map_err(|_| PortablePackageError {
        code: ErrorCode::InvalidUtf8,
        message: format!("{label} must be well-formed UTF-8"),
    })?;
    let value: Value =
        serde_json::from_slice(text.as_bytes()).map_err(|error| PortablePackageError {
            code: ErrorCode::InvalidCanonicalJson,
            message: format!("{label} is not valid JSON: {error}"),
        })?;
    if canonical_json(&value, limits)? != bytes {
        return fail(
            ErrorCode::NoncanonicalJson,
            format!("{label} must contain canonical JSON bytes"),
        );
    }
    Ok(value)
}

fn signature_bytes<'a>(
    signature: &'a SignatureWire,
    seen: &mut HashSet<&'a str>,
) -> Result<Vec<u8>> {
    if signature.algorithm != "Ed25519" {
        return fail(
            ErrorCode::UnsupportedSignatureAlgorithm,
            "only Ed25519 signatures are supported",
        );
    }
    require_identifier(&signature.key_id, "signatures.keyId")?;
    if !seen.insert(signature.key_id.as_str()) {
        return fail(ErrorCode::DuplicateSignature, "duplicate signature key ID");
    }
    decode_base64(
        &signature.signature_base64,
        "signatures.signatureBase64",
        256,
    )
}

fn verify_signatures(
    signatures: &[SignatureWire],
    payload_bytes: &[u8],
    profile: &VerificationProfile<'_>,
) -> Result<Vec<String>> {
    if profile.trusted_keys.is_empty() {
        return fail(
            ErrorCode::InvalidTrustStore,
            "trustedKeys must not be empty",
        );
    }
    let mut trusted = HashMap::new();
    for key in profile.trusted_keys {
        require_identifier(&key.key_id, "trustedKeys.keyId")?;
        let verifying_key =
            VerifyingKey::from_bytes(&key.public_key).map_err(|_| PortablePackageError {
                code: ErrorCode::InvalidTrustStore,
                message: format!("trusted key {} is invalid Ed25519 data", key.key_id),
            })?;
        if trusted.insert(key.key_id.as_str(), verifying_key).is_some() {
            return fail(
                ErrorCode::InvalidTrustStore,
                "trustedKeys contains a duplicate key ID",
            );
        }
    }
    let mut revoked = HashSet::new();
    for key_id in profile.revoked_key_ids {
        require_identifier(key_id, "revokedKeyIds")?;
        revoked.insert(key_id.as_str());
    }
    let mut seen = HashSet::new();
    let mut accepted = Vec::new();
    let mut saw_revoked = false;
    for signature in signatures {
        let signature_bytes = signature_bytes(signature, &mut seen)?;
        if revoked.contains(signature.key_id.as_str()) {
            saw_revoked = true;
            continue;
        }
        let Some(key) = trusted.get(signature.key_id.as_str()) else {
            continue;
        };
        let Ok(parsed_signature) = Signature::from_slice(&signature_bytes) else {
            continue;
        };
        if key.verify(payload_bytes, &parsed_signature).is_ok() {
            accepted.push(signature.key_id.clone());
        }
    }
    if accepted.is_empty() {
        if saw_revoked {
            return fail(
                ErrorCode::SigningKeyRevoked,
                "no active trusted signature remains after revocation",
            );
        }
        return fail(
            ErrorCode::UntrustedSignature,
            "no active trusted signature verifies the payload",
        );
    }
    accepted.sort();
    Ok(accepted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn signed_finite_monitoring_package_reaches_the_real_native_loader() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let output = Command::new("node")
            .arg(root.join("tests/native-monitoring-package-fixture.mjs"))
            .current_dir(&root)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let loader = |bytes: &[u8], context: &TargetLoaderContext<'_>| {
            assert_eq!(
                context.manifest["monitoring"]["patterns"][0]["sequence"]
                    .as_array()
                    .unwrap()
                    .len(),
                2
            );
            ghostflow_core::Module::load(bytes)
                .map(|_| true)
                .map_err(|error| error.to_string())
        };
        let abis = strings(&["GhostFlow/context-scan-abi-v5"]);
        let formats = strings(&["GhostFlow/control-v10"]);
        let capabilities = [
            Capability {
                kind: "actuator".into(),
                name: "pump".into(),
                value_type: "bool".into(),
            },
            Capability {
                kind: "sensor".into(),
                name: "start".into(),
                value_type: "bool".into(),
            },
        ];
        let mut current = profile(&loader);
        current.supported_runtime_abis = &abis;
        current.supported_manifest_formats = &formats;
        current.available_capabilities = &capabilities;
        verify_portable_package(&output.stdout, &current).unwrap();
    }

    #[test]
    fn finite_monitoring_sequences_and_cycles_require_bounded_declared_stages() {
        let manifest = serde_json::json!({
            "configs": [{"name": "first_time", "type": "Duration", "settings": {}}, {"name": "rest_time", "type": "Duration", "settings": {}}],
            "outputs": [{"name": "valve", "type": "Bool"}],
            "timers": [{"name": "age", "state": "phase"}],
            "monitoring": {"schema": "GhostFlow/monitoring-plan-v1", "patterns": [{
                "kind": "configured-timed-output", "outputName": "valve", "stateName": "phase",
                "timerId": "age", "configName": "first_time", "activeValue": 1,
                "sequence": [{"value": 1, "configName": "first_time"}, {"value": 2, "configName": "rest_time"}]
            }]}
        });
        verify_monitoring_plan(&manifest).unwrap();
        let mut cycle = manifest.clone();
        let pattern = cycle["monitoring"]["patterns"][0].as_object_mut().unwrap();
        let stages = pattern.remove("sequence").unwrap();
        pattern.insert("cycle".into(), stages);
        verify_monitoring_plan(&cycle).unwrap();
        let mut fixed = manifest.clone();
        let pattern = fixed["monitoring"]["patterns"][0].as_object_mut().unwrap();
        pattern.remove("configName");
        pattern.insert("durationMs".into(), 8000.into());
        pattern["sequence"][0] = serde_json::json!({"value": 1, "durationMs": 8000});
        verify_monitoring_plan(&fixed).unwrap();
        for scenario in 0..4 {
            let mut bad = fixed.clone();
            let pattern = &mut bad["monitoring"]["patterns"][0];
            match scenario {
                0 => pattern["configName"] = "first_time".into(),
                1 => pattern["sequence"][1]["durationMs"] = 2000.into(),
                2 => pattern["sequence"][0]["durationMs"] = 7000.into(),
                _ => pattern["durationMs"] = 0.into(),
            }
            assert_eq!(
                verify_monitoring_plan(&bad).unwrap_err().code,
                ErrorCode::ManifestMismatch
            );
        }
        for scenario in 0..8 {
            let mut bad = manifest.clone();
            let pattern = &mut bad["monitoring"]["patterns"][0];
            match scenario {
                0 => pattern["cycle"] = pattern["sequence"].clone(),
                1 => pattern["sequence"] = serde_json::json!([]),
                2 => {
                    pattern["sequence"] =
                        serde_json::json!([{"value": 1, "configName": "first_time"}])
                }
                3 => pattern["sequence"][1]["value"] = serde_json::json!(1),
                4 => pattern["sequence"][1]["configName"] = serde_json::json!("undeclared"),
                5 => pattern["sequence"][0]["value"] = serde_json::json!(3),
                6 => pattern["sequence"][0]["extra"] = serde_json::json!(true),
                _ => pattern["sequence"][1]["value"] = serde_json::json!(4_294_967_296u64),
            }
            assert_eq!(
                verify_monitoring_plan(&bad).unwrap_err().code,
                ErrorCode::ManifestMismatch,
                "scenario {scenario}"
            );
        }
    }

    #[test]
    fn prepared_solar_package_monitoring_is_accepted_and_malformed_plans_are_rejected() {
        let package: Value = serde_json::from_slice(include_bytes!(
            "../tests/fixtures/solar-monitoring-622.gfpk.json"
        ))
        .unwrap();
        let payload = &package["payload"];
        let manifest_bytes = BASE64
            .decode(payload["manifest"]["contentBase64"].as_str().unwrap())
            .unwrap();
        let manifest: Value = serde_json::from_slice(&manifest_bytes).unwrap();
        let bytecode = BASE64
            .decode(payload["bytecode"]["contentBase64"].as_str().unwrap())
            .unwrap();
        let module = ghostflow_core::Module::load(&bytecode).unwrap();
        let caps = [Capability {
            kind: "actuator".into(),
            name: "running".into(),
            value_type: "bool".into(),
        }];
        verify_manifest(
            &manifest,
            "GhostFlow/control-v15",
            payload["bytecode"]["sha256"].as_str().unwrap(),
            &caps,
        )
        .expect("prepared Solar manifest must pass native manifest verification");
        assert_eq!(module.bytecode_format_version(), 16);
        assert_eq!(manifest["monitoring"]["patterns"][0]["durationMs"], 300_000);
        for (condition, accepted) in [
            (serde_json::json!("schedule-only"), true),
            (serde_json::json!("conditional"), true),
            (serde_json::json!("guaranteed"), false),
            (serde_json::Value::Null, false),
        ] {
            let mut candidate = manifest.clone();
            candidate["monitoring"]["patterns"][0]["startCondition"] = condition;
            assert_eq!(verify_monitoring_plan(&candidate).is_ok(), accepted);
        }
        let loader = |bytes: &[u8], _: &TargetLoaderContext<'_>| {
            ghostflow_core::Module::load(bytes)
                .map(|_| true)
                .map_err(|error| error.to_string())
        };
        let identity = &payload["identity"];
        let compiler_revision = identity["compilerRevision"].as_str().unwrap();
        let binding_revision = identity["bindingRevision"].as_str().unwrap();
        let semantics = vec![identity["runtimeSemantics"].as_str().unwrap().to_owned()];
        let abis = vec![identity["runtimeAbi"].as_str().unwrap().to_owned()];
        let formats = vec![payload["manifest"]["format"].as_str().unwrap().to_owned()];
        let available_capabilities: Vec<Capability> = identity["requiredCapabilities"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| Capability {
                kind: item["kind"].as_str().unwrap().to_owned(),
                name: item["name"].as_str().unwrap().to_owned(),
                value_type: item["type"].as_str().unwrap().to_owned(),
            })
            .collect();
        let trusted_keys = [TrustedKey {
            key_id: "rfc8032-test-1-lab-only".into(),
            public_key: public_key(),
        }];
        let profile = VerificationProfile {
            trusted_keys: &trusted_keys,
            revoked_key_ids: &[],
            expected_compiler_revision: compiler_revision,
            supported_runtime_semantics: &semantics,
            supported_runtime_features: &[],
            supported_runtime_abis: &abis,
            supported_manifest_formats: &formats,
            available_capabilities: &available_capabilities,
            expected_binding_revision: binding_revision,
            target_loader: &loader,
            limits: VerifierLimits::default(),
        };
        verify_portable_package(
            include_bytes!("../tests/fixtures/solar-monitoring-622.gfpk.json"),
            &profile,
        )
        .expect("prepared Solar package must pass the complete native verifier");

        for scenario in 0..9 {
            let mut bad = manifest.clone();
            match scenario {
                0 => bad["monitoring"]["schema"] = serde_json::json!("other"),
                1 => bad["monitoring"]["patterns"][0]["kind"] = serde_json::json!("dependency"),
                2 => bad["monitoring"]["patterns"][0]["durationMs"] = serde_json::json!(0),
                3 => bad["monitoring"]["patterns"][0]["outputName"] = serde_json::json!("missing"),
                4 => bad["monitoring"]["patterns"][0]["stateName"] = serde_json::json!("other"),
                5 => bad["monitoring"]["patterns"][0]["timerId"] = serde_json::json!("missing"),
                6 => bad["monitoring"]["patterns"][0]["scheduleId"] = serde_json::json!("missing"),
                7 => bad["monitoring"]["patterns"][0]["extra"] = serde_json::json!(true),
                _ => bad["outputs"][0]["type"] = serde_json::json!("Number"),
            }
            assert_eq!(
                verify_manifest(
                    &bad,
                    "GhostFlow/control-v15",
                    payload["bytecode"]["sha256"].as_str().unwrap(),
                    &caps,
                )
                .unwrap_err()
                .code,
                ErrorCode::ManifestMismatch,
                "scenario {scenario}"
            );
        }
        let mut bad = manifest.clone();
        bad["monitoring"]["patterns"] = serde_json::json!([
            bad["monitoring"]["patterns"][0],
            bad["monitoring"]["patterns"][0]
        ]);
        assert_eq!(
            verify_manifest(
                &bad,
                "GhostFlow/control-v15",
                payload["bytecode"]["sha256"].as_str().unwrap(),
                &caps,
            )
            .unwrap_err()
            .code,
            ErrorCode::ManifestMismatch
        );
    }

    #[test]
    fn output_observation_manifest_and_bytecode_bindings_are_strict() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let output = Command::new("node").args(["--input-type=module", "-e", r#"
            import { compileSource } from './tools/compile-source.mjs';
            const c = await compileSource('# Observe\n\n```ghost\ncontrol Observe { output pump: Bool; output alarm: Bool; pump <- true; alarm <- output_status(pump) == OutputPending; }\n```\n', { filename: 'observe.ghost.md' });
            process.stdout.write(JSON.stringify({ manifest: c.manifest, bytes: Buffer.from(c.bytes).toString('base64') }));
        "#]).current_dir(root).output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let fixture: Value = serde_json::from_slice(&output.stdout).unwrap();
        let bytes = BASE64.decode(fixture["bytes"].as_str().unwrap()).unwrap();
        let module = ghostflow_core::Module::load(&bytes).unwrap();
        let manifest = &fixture["manifest"];
        let caps = ["pump", "alarm"].map(|name| Capability {
            kind: "actuator".into(),
            name: name.into(),
            value_type: "bool".into(),
        });
        let verify = |candidate: &Value| {
            verify_manifest(
                candidate,
                candidate["format"].as_str().unwrap(),
                manifest["bytecodeSha256"].as_str().unwrap(),
                &caps,
            )?;
            verify_output_observation_bindings(candidate, &module, "GhostFlow/framed-scan-abi-v1")
        };
        verify(manifest).unwrap();
        assert!(verify_output_observation_bindings(
            manifest,
            &module,
            "GhostFlow/context-scan-abi-v5"
        )
        .is_err());
        for scenario in 0..10 {
            let mut bad = manifest.clone();
            match scenario {
                0 => {
                    bad.as_object_mut().unwrap().remove("outputObservations");
                }
                1 => bad["outputObservations"] = serde_json::json!([]),
                2 => {
                    let descriptor = bad["outputObservations"][0].clone();
                    bad["outputObservations"]
                        .as_array_mut()
                        .unwrap()
                        .push(descriptor);
                }
                3 => bad["outputObservations"][0]["extra"] = serde_json::json!(true),
                4 => bad["outputObservations"][0]["statusInput"] = serde_json::json!("forged"),
                5 => bad["outputObservations"][0]["output"] = serde_json::json!("missing"),
                6 => bad["outputs"][0]["type"] = serde_json::json!("Number"),
                7 => {
                    bad["format"] = serde_json::json!("GhostFlow/control-v1");
                    bad.as_object_mut().unwrap().remove("outputObservations");
                }
                8 => {
                    bad["inputs"] =
                        serde_json::json!([{ "name": "__gf_output_pump_status", "type": "Number" }])
                }
                _ => {
                    bad["outputObservations"][0]["output"] = serde_json::json!("alarm");
                    for (key, role) in OUTPUT_OBSERVATION_ROLES {
                        bad["outputObservations"][0][key] =
                            serde_json::json!(format!("__gf_output_alarm_{role}"));
                    }
                }
            }
            assert_eq!(
                verify(&bad).unwrap_err().code,
                ErrorCode::ManifestMismatch,
                "scenario {scenario}"
            );
        }
    }

    #[test]
    fn executable_at_remains_outside_signed_package_profile() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let output = Command::new("node")
            .arg(root.join("tests/native-at-bytecode-fixture.mjs"))
            .current_dir(&root)
            .output()
            .expect("Node must compile the At artifact");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let bytes = BASE64.decode(&output.stdout).unwrap();
        ghostflow_core::Module::load(&bytes).expect("At must be executable in the core");
        assert_eq!(
            validate_gfb1(&bytes).unwrap_err().code,
            ErrorCode::UnsupportedBytecodeVersion
        );
    }

    fn fixture_for(scenario: &str) -> Vec<u8> {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let periodic = scenario.strip_prefix("gfb11-periodic-");
        let civil = scenario.strip_prefix("civil-range-");
        let output = Command::new("node")
            .arg(root.join(if civil.is_some() {
                "tests/native-civil-range-package-fixture.mjs"
            } else if periodic.is_some() {
                "tests/native-gfb11-periodic-package-fixture.mjs"
            } else {
                "tests/native-portable-package-fixture.mjs"
            }))
            .arg(civil.or(periodic).unwrap_or(scenario))
            .current_dir(&root)
            .output()
            .expect("Node must generate the portable-package fixture");
        assert!(
            output.status.success(),
            "fixture generation failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        output.stdout
    }

    fn fixture() -> Vec<u8> {
        fixture_for("valid")
    }

    #[test]
    fn signed_live_range_binds_configs_and_schedule_before_loading() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let output = Command::new("node")
            .arg(root.join("tests/live-range-package-fixture.mjs"))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let fixtures: Value = serde_json::from_slice(&output.stdout).unwrap();
        let keys = [TrustedKey {
            key_id: "live-range-test".into(),
            public_key: serde_json::from_value(fixtures["publicKey"].clone()).unwrap(),
        }];
        let manifests = strings(&["GhostFlow/control-v19", "GhostFlow/control-v20"]);
        for row in fixtures["cases"].as_array().unwrap() {
            let name = row[0].as_str().unwrap();
            let valid = name.starts_with("valid-") || name == "empty";
            let reached = std::cell::Cell::new(false);
            let loader = |bytes: &[u8],
                          context: &TargetLoaderContext<'_>|
             -> std::result::Result<bool, String> {
                reached.set(true);
                let module = ghostflow_core::Module::load(bytes).map_err(|e| e.to_string())?;
                Ok(context.manifest["format"]
                    == format!("GhostFlow/control-v{}", module.bytecode_format_version()))
            };
            let mut current = profile(&loader);
            current.trusted_keys = &keys;
            current.supported_manifest_formats = &manifests;
            let result = verify_portable_package(row[1].as_str().unwrap().as_bytes(), &current);
            assert_eq!(reached.get(), valid, "{name}: {:?}", result.as_ref().err());
            if valid {
                result.unwrap();
            } else {
                let code = if name.starts_with("signature-") {
                    ErrorCode::UntrustedSignature
                } else {
                    ErrorCode::ManifestMismatch
                };
                assert_eq!(result.unwrap_err().code, code, "{name}");
            }
        }
    }

    #[test]
    fn signed_civil_range_and_lifecycle_bind_owner_descriptors_and_predicates() {
        let loader = |bytes: &[u8],
                      context: &TargetLoaderContext<'_>|
         -> std::result::Result<bool, String> {
            let module = ghostflow_core::Module::load(bytes).map_err(|error| error.to_string())?;
            assert_eq!(module.bytecode_format_version(), 21);
            assert_eq!(context.manifest["format"], "GhostFlow/control-v21");
            assert_eq!(
                module.lifecycle().is_some(),
                u16::from_le_bytes([bytes[4], bytes[5]]) == 22
            );
            Ok(true)
        };
        let mut current = profile(&loader);
        let manifests = strings(&["GhostFlow/control-v21", "GhostFlow/control-v10"]);
        let capabilities = vec![
            Capability {
                kind: "actuator".into(),
                name: "pump".into(),
                value_type: "bool".into(),
            },
            Capability {
                kind: "sensor".into(),
                name: "request".into(),
                value_type: "bool".into(),
            },
        ];
        current.supported_manifest_formats = &manifests;
        current.available_capabilities = &capabilities;
        for scenario in [
            "valid",
            "lifecycle-valid",
            "predicate-valid",
            "lifecycle-predicate-valid",
            "operators-valid",
            "lifecycle-operators-valid",
            "predicate-result-valid",
            "lifecycle-predicate-result-valid",
        ] {
            verify_portable_package(&fixture_for(&format!("civil-range-{scenario}")), &current)
                .unwrap();
        }
        let reject_loader =
            |_: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
                panic!("re-signed civil Range mismatch reached target loader")
            };
        current.target_loader = &reject_loader;
        for prefix in ["", "lifecycle-"] {
            for scenario in [
                "wrong-zone",
                "wrong-slots",
                "wrong-duration",
                "wrong-site",
                "wrong-name",
                "wrong-gap",
                "wrong-dst",
                "wrong-when",
                "wrong-cancel",
                "missing-schedule",
                "duplicate-schedule",
                "extra-policy",
                "wrong-format",
                "wrong-abi",
                "wrong-header",
                "extra-config",
                "predicate-tamper",
                "predicate-result-tamper",
            ] {
                let error = verify_portable_package(
                    &fixture_for(&format!("civil-range-{prefix}{scenario}")),
                    &current,
                )
                .unwrap_err();
                assert!(
                    matches!(
                        error.code,
                        ErrorCode::ManifestMismatch | ErrorCode::UnsupportedBytecodeVersion
                    ),
                    "{prefix}{scenario}: {error:?}"
                );
            }
        }
    }

    fn public_key() -> [u8; 32] {
        [
            0xd7, 0x5a, 0x98, 0x01, 0x82, 0xb1, 0x0a, 0xb7, 0xd5, 0x4b, 0xfe, 0xd3, 0xc9, 0x64,
            0x07, 0x3a, 0x0e, 0xe1, 0x72, 0xf3, 0xda, 0xa6, 0x23, 0x25, 0xaf, 0x02, 0x1a, 0x68,
            0xf7, 0x07, 0x51, 0x1a,
        ]
    }

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).into()).collect()
    }
    fn capabilities() -> Vec<Capability> {
        vec![
            Capability {
                kind: "actuator".into(),
                name: "pump".into(),
                value_type: "bool".into(),
            },
            Capability {
                kind: "actuator".into(),
                name: "valve".into(),
                value_type: "bool".into(),
            },
            Capability {
                kind: "sensor".into(),
                name: "start".into(),
                value_type: "bool".into(),
            },
            Capability {
                kind: "sensor".into(),
                name: "stop".into(),
                value_type: "bool".into(),
            },
        ]
    }

    fn profile<'a>(loader: &'a dyn TargetLoader) -> VerificationProfile<'a> {
        let keys = Box::leak(Box::new(vec![TrustedKey {
            key_id: "test-current-2026".into(),
            public_key: public_key(),
        }]));
        let revoked = Box::leak(Box::new(Vec::new()));
        let semantics = Box::leak(Box::new(strings(&["GhostFlow/runtime-semantics-v1"])));
        let abis = Box::leak(Box::new(strings(&[
            "GhostFlow/framed-scan-abi-v1",
            "GhostFlow/context-scan-abi-v5",
        ])));
        let manifests = Box::leak(Box::new(strings(&[
            "GhostFlow/control-v1",
            "GhostFlow/control-v10",
        ])));
        let capabilities = Box::leak(Box::new(capabilities()));
        VerificationProfile {
            trusted_keys: keys,
            revoked_key_ids: revoked,
            expected_compiler_revision: "c0bef0e",
            supported_runtime_semantics: semantics,
            supported_runtime_features: &[],
            supported_runtime_abis: abis,
            supported_manifest_formats: manifests,
            available_capabilities: capabilities,
            expected_binding_revision: "virtual-two-output-v1",
            target_loader: loader,
            limits: VerifierLimits::default(),
        }
    }

    #[test]
    fn percent_runtime_feature_is_bound_to_verified_instructions_and_target_support() {
        let loader =
            |bytes: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
                ghostflow_core::Module::load(bytes)
                    .map(|_| true)
                    .map_err(|error| error.to_string())
            };
        let mut current = profile(&loader);
        let features = strings(&["percent-range-v1"]);
        let capabilities = vec![Capability {
            kind: "actuator".into(),
            name: "pump".into(),
            value_type: "number".into(),
        }];
        current.supported_runtime_features = &features;
        current.available_capabilities = &capabilities;
        let fixture = |scenario: &str| {
            let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
            let output = Command::new("node")
                .arg(root.join("tests/percent-native-package-fixture.mjs"))
                .arg(scenario)
                .current_dir(&root)
                .output()
                .expect("Node must generate the Percent package fixture");
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            output.stdout
        };
        let valid = fixture("valid");
        verify_portable_package(&valid, &current).unwrap();
        current.supported_runtime_features = &[];
        assert_eq!(
            verify_portable_package(&valid, &current).unwrap_err().code,
            ErrorCode::UnsupportedRuntimeFeature
        );
        current.supported_runtime_features = &features;
        for scenario in ["missing", "forged", "unknown", "duplicate", "malformed"] {
            assert_eq!(
                verify_portable_package(&fixture(scenario), &current)
                    .unwrap_err()
                    .code,
                ErrorCode::ManifestMismatch,
                "{scenario}"
            );
        }
    }

    #[test]
    fn signed_adaptive_bool_package_binds_strategy_queries_and_rejects_resigned_tampering() {
        let accept =
            |bytes: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
                ghostflow_core::Module::load(bytes)
                    .map(|_| true)
                    .map_err(|error| error.to_string())
            };
        let mut current = profile(&accept);
        let capabilities = vec![Capability {
            kind: "actuator".into(),
            name: "pump".into(),
            value_type: "bool".into(),
        }];
        current.available_capabilities = &capabilities;
        let verified = verify_portable_package(&fixture_for("adapt-valid"), &current).unwrap();
        assert_eq!(
            verified.manifest["sensors"][0]["optional"],
            Value::Bool(true)
        );
        assert_eq!(verified.manifest["strategies"].as_array().unwrap().len(), 2);
        for present in [false, true] {
            let mut runtime = ghostflow_core::Runtime::new(4);
            runtime.install(
                ghostflow_core::Module::load(&verified.bytecode_copy()).unwrap(),
                false,
            );
            runtime
                .add_capability(ghostflow_core::Capability::new(
                    "actuator",
                    "pump",
                    ghostflow_core::Type::Bool,
                ))
                .unwrap();
            if present {
                runtime
                    .add_capability(ghostflow_core::Capability::new(
                        "sensor",
                        "door",
                        ghostflow_core::Type::Bool,
                    ))
                    .unwrap();
            }
            runtime.activate().unwrap();
            let sensor = &verified.manifest["sensors"][0];
            runtime
                .set_input(
                    sensor["valueInput"].as_str().unwrap(),
                    ghostflow_core::Value::Bool(true),
                )
                .unwrap();
            runtime
                .set_input(
                    sensor["okInput"].as_str().unwrap(),
                    ghostflow_core::Value::Bool(true),
                )
                .unwrap();
            runtime
                .set_input(
                    sensor["faultInput"].as_str().unwrap(),
                    ghostflow_core::Value::Number(0.0),
                )
                .unwrap();
            assert_eq!(
                runtime.tick().unwrap().safe_intents["pump"],
                ghostflow_core::Value::Bool(present)
            );
        }
        let reject = |_: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
            panic!("forged metadata must reject before loader")
        };
        current.target_loader = &reject;
        for scenario in [
            "adapt-priority",
            "adapt-name",
            "adapt-match",
            "adapt-output",
            "adapt-policy",
            "adapt-unpaired",
            "adapt-missing",
            "adapt-bytecode",
        ] {
            assert_eq!(
                verify_portable_package(&fixture_for(scenario), &current)
                    .unwrap_err()
                    .code,
                ErrorCode::ManifestMismatch,
                "{scenario}"
            );
        }
    }

    #[test]
    fn signed_window_package_binds_gfb4_and_executes_in_the_native_core() {
        use ghostflow_core::{
            temporal::{RootDensity, TargetBudget},
            temporal_runtime::TemporalActivation,
            Module, Runtime, Type, Value as MachineValue,
        };
        let loader =
            |bytes: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
                Module::load(bytes)
                    .map(|_| true)
                    .map_err(|error| error.to_string())
            };
        let capabilities = vec![
            Capability {
                kind: "actuator".into(),
                name: "pump".into(),
                value_type: "bool".into(),
            },
            Capability {
                kind: "sensor".into(),
                name: "probe".into(),
                value_type: "number".into(),
            },
        ];
        let formats = strings(&["GhostFlow/control-v4"]);
        let mut current = profile(&loader);
        current.available_capabilities = &capabilities;
        current.supported_manifest_formats = &formats;
        let verified = verify_portable_package(&fixture_for("window-valid"), &current).unwrap();
        let module = Module::load(&verified.bytecode_copy()).unwrap();
        let root = module.temporal_requirements().unwrap().roots[0].source_tag;
        let mut runtime = Runtime::new(2);
        runtime.install(module, false);
        runtime
            .add_capability(ghostflow_core::Capability::new(
                "actuator",
                "pump",
                Type::Bool,
            ))
            .unwrap();
        runtime
            .activate_with_temporal(&TemporalActivation {
                root_density: vec![RootDensity {
                    source_tag: root,
                    max_observations: 3,
                    interval_ms: 1000,
                }],
                budget: TargetBudget {
                    max_retained_samples: 12,
                    max_bytes: 1_000_000,
                },
                time_epoch: 5,
            })
            .unwrap();
        let sensor = &verified.manifest["sensors"][0];
        for (id, now, value, expected) in [(1, 1000, 280.0, false), (2, 1400, 284.0, true)] {
            for (key, value) in [
                ("valueInput", MachineValue::Number(value)),
                ("okInput", MachineValue::Bool(true)),
                ("faultInput", MachineValue::Number(0.0)),
                ("samplePresentInput", MachineValue::Bool(true)),
                ("sampleEpochInput", MachineValue::Number(1.0)),
                ("sampleIdInput", MachineValue::Number(id as f64)),
                ("sampleTimestampInput", MachineValue::Number(now as f64)),
            ] {
                runtime
                    .set_input(sensor[key].as_str().unwrap(), value)
                    .unwrap();
            }
            runtime
                .set_input("__gf_time_epoch", MachineValue::Number(5.0))
                .unwrap();
            let trace = runtime.tick_at(now).unwrap();
            assert_eq!(trace.safe_intents["pump"], MachineValue::Bool(expected));
            if id == 2 {
                assert_eq!(
                    trace
                        .window_trace
                        .iter()
                        .map(|entry| entry.outcome.value)
                        .collect::<Vec<_>>(),
                    vec![Some(282.0), Some(280.0), Some(284.0), Some(10.0)]
                );
            }
        }
    }

    #[test]
    fn signed_window_manifest_substitutions_fail_before_native_loader() {
        let called = std::cell::Cell::new(false);
        let loader = |_: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
            called.set(true);
            Ok(true)
        };
        let capabilities = vec![
            Capability {
                kind: "actuator".into(),
                name: "pump".into(),
                value_type: "bool".into(),
            },
            Capability {
                kind: "sensor".into(),
                name: "probe".into(),
                value_type: "number".into(),
            },
        ];
        let formats = strings(&["GhostFlow/control-v1", "GhostFlow/control-v4"]);
        let mut current = profile(&loader);
        current.available_capabilities = &capabilities;
        current.supported_manifest_formats = &formats;
        for scenario in [
            "window-zero-duration",
            "window-duration-mismatch",
            "window-operation-mismatch",
            "window-slot-mismatch",
            "window-site-mismatch",
            "window-payload-mismatch",
            "window-source-tag-mismatch",
            "window-missing-signal",
            "window-missing-sample-input",
            "window-unknown-key",
            "window-format-mismatch",
            "window-clock-mismatch",
            "window-bytecode-duration",
        ] {
            let error = verify_portable_package(&fixture_for(scenario), &current).unwrap_err();
            assert_eq!(
                error.code,
                ErrorCode::ManifestMismatch,
                "{scenario}: {error:?}"
            );
            assert!(!called.get(), "{scenario} reached target loader");
        }
    }

    #[test]
    fn signed_nested_window_dependencies_bind_to_verified_bytecode() {
        let called = std::cell::Cell::new(false);
        let loader =
            |bytes: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
                called.set(true);
                ghostflow_core::Module::load(bytes)
                    .map(|_| true)
                    .map_err(|error| error.to_string())
            };
        let capabilities = vec![
            Capability {
                kind: "actuator".into(),
                name: "pump".into(),
                value_type: "bool".into(),
            },
            Capability {
                kind: "sensor".into(),
                name: "probe".into(),
                value_type: "number".into(),
            },
        ];
        let formats = strings(&["GhostFlow/control-v4"]);
        let mut current = profile(&loader);
        current.available_capabilities = &capabilities;
        current.supported_manifest_formats = &formats;
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        for scenario in [
            "valid",
            "dependency-removed",
            "dependency-empty",
            "dependency-site",
            "dependency-slot",
            "dependency-name",
            "dependency-unknown-key",
            "dependency-null",
            "dependency-object",
            "dependency-negative-slot",
            "dependency-huge-slot",
            "dependency-negative-site",
            "dependency-huge-site",
        ] {
            called.set(false);
            let output = Command::new("node")
                .arg(root.join("tests/native-window-derived-fixture.mjs"))
                .arg(scenario)
                .current_dir(&root)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "fixture {scenario}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            let result = verify_portable_package(&output.stdout, &current);
            if scenario == "valid" {
                let verified = result.unwrap();
                assert!(called.get());
                assert_eq!(
                    verified.manifest["signals"][1]["upstreamWindows"][0]["name"],
                    "inner"
                );
            } else {
                assert_eq!(
                    result.unwrap_err().code,
                    ErrorCode::ManifestMismatch,
                    "{scenario}"
                );
                assert!(!called.get(), "{scenario} reached target loader");
            }
        }
    }

    #[test]
    fn actual_js_package_verifies_before_native_loader_receives_gfb() {
        let bytes = fixture();
        let loader = |bytes: &[u8],
                      context: &TargetLoaderContext<'_>|
         -> std::result::Result<bool, String> {
            assert_eq!(&bytes[..4], b"GFB1");
            assert_eq!(
                context.manifest["bytecodeSha256"].as_str(),
                Some(sha256_hex(bytes).as_str())
            );
            Ok(true)
        };
        let verified = verify_portable_package(&bytes, &profile(&loader)).unwrap();
        assert_eq!(verified.source.filename, "01-latch.ghost.md");
        assert_eq!(verified.accepted_key_ids, vec!["test-current-2026"]);
        assert_eq!(&verified.bytecode_copy()[..4], b"GFB1");
    }

    #[test]
    fn trusted_builder_constraint_proof_is_signed_transport_not_native_semantic_proof() {
        // The builder owns semantic replay/checking. Native verification checks
        // signed transport and loader compatibility, not the host proof theorem.
        let bytes = fixture_for("constraint-proof-valid");
        let loader = |bytes: &[u8],
                      _context: &TargetLoaderContext<'_>|
         -> std::result::Result<bool, String> {
            assert_eq!(&bytes[..4], b"GFB1");
            Ok(true)
        };
        let verified = verify_portable_package(&bytes, &profile(&loader)).unwrap();
        assert_eq!(verified.accepted_key_ids, vec!["test-current-2026"]);
        let trace = &verified.source_map["traceMetadata"];
        assert_eq!(trace["format"], "GhostFlow/source-trace-v2");
        assert_eq!(
            trace["constraintProof"]["original"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            trace["constraintProof"]["compiled"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            trace["constraintProof"]["sourceToCompiled"],
            serde_json::json!([0, 0])
        );
    }

    #[test]
    fn development_signature_policy_is_explicit_and_unauthenticated() {
        let loader = |_bytes: &[u8],
                      _context: &TargetLoaderContext<'_>|
         -> std::result::Result<bool, String> { Ok(true) };
        let mut envelope: Value = serde_json::from_slice(&fixture()).unwrap();
        envelope["signatures"] = serde_json::json!([]);
        let bytes = development_test_transport(&envelope);
        let mut current = profile(&loader);
        current.trusted_keys = &[];
        assert_eq!(
            verify_portable_package(&bytes, &current).unwrap_err().code,
            ErrorCode::SignatureCount
        );
        let admitted = verify_portable_package_with_signature_policy(
            &bytes,
            &current,
            SignaturePolicy::DevelopmentBypass,
        )
        .unwrap();
        assert_eq!(
            admitted.signature_authentication,
            SignatureAuthentication::DevelopmentBypass
        );
        assert!(admitted.accepted_key_ids.is_empty());
        let strict = verify_portable_package(&fixture(), &profile(&loader)).unwrap();
        assert_eq!(
            strict.signature_authentication,
            SignatureAuthentication::Authenticated
        );
        let untrusted = verify_portable_package_with_signature_policy(
            &fixture(),
            &current,
            SignaturePolicy::DevelopmentBypass,
        )
        .unwrap();
        assert!(untrusted.accepted_key_ids.is_empty());
        assert_eq!(untrusted.source.sha256, strict.source.sha256);
        assert_eq!(untrusted.bytecode_copy(), strict.bytecode_copy());
        envelope["signatures"] = serde_json::json!([{
            "algorithm": "Ed25519", "keyId": "test-current-2026",
            "signatureBase64": BASE64.encode([0u8; 64])
        }]);
        let bytes = development_test_transport(&envelope);
        assert_eq!(
            verify_portable_package(&bytes, &profile(&loader))
                .unwrap_err()
                .code,
            ErrorCode::UntrustedSignature
        );
        assert!(verify_portable_package_with_signature_policy(
            &bytes,
            &current,
            SignaturePolicy::DevelopmentBypass
        )
        .unwrap()
        .accepted_key_ids
        .is_empty());
    }

    #[test]
    fn development_bypass_retains_integrity_and_compatibility_checks() {
        let loader =
            |_bytes: &[u8],
             _context: &TargetLoaderContext<'_>|
             -> std::result::Result<bool, String> { panic!("loader must not run") };
        let mut envelope: Value = serde_json::from_slice(&fixture()).unwrap();
        envelope["signatures"] = serde_json::json!([]);
        envelope["payloadSha256"] = serde_json::json!("0".repeat(64));
        let bytes = development_test_transport(&envelope);
        assert_eq!(
            verify_portable_package_with_signature_policy(
                &bytes,
                &profile(&loader),
                SignaturePolicy::DevelopmentBypass
            )
            .unwrap_err()
            .code,
            ErrorCode::DigestMismatch
        );
        let mut current = profile(&loader);
        current.expected_binding_revision = "different-binding";
        assert_eq!(
            verify_portable_package_with_signature_policy(
                &fixture(),
                &current,
                SignaturePolicy::DevelopmentBypass
            )
            .unwrap_err()
            .code,
            ErrorCode::BindingRevisionMismatch
        );
        current = profile(&loader);
        current.supported_runtime_abis = &[];
        assert_eq!(
            verify_portable_package_with_signature_policy(
                &fixture(),
                &current,
                SignaturePolicy::DevelopmentBypass
            )
            .unwrap_err()
            .code,
            ErrorCode::InvalidVerifierOptions
        );
        for (artifact, expected) in [
            ("source", ErrorCode::SourceDigestMismatch),
            ("bytecode", ErrorCode::BytecodeDigestMismatch),
        ] {
            let mut envelope: Value = serde_json::from_slice(&fixture()).unwrap();
            envelope["payload"][artifact]["sha256"] = serde_json::json!("0".repeat(64));
            envelope["payloadSha256"] = serde_json::json!(sha256_hex(
                &canonical_json(&envelope["payload"], VerifierLimits::default()).unwrap()
            ));
            let bytes = development_test_transport(&envelope);
            assert_eq!(
                verify_portable_package_with_signature_policy(
                    &bytes,
                    &profile(&loader),
                    SignaturePolicy::DevelopmentBypass
                )
                .unwrap_err()
                .code,
                expected
            );
        }
    }

    #[test]
    fn development_bypass_rejects_malformed_signature_metadata() {
        let loader =
            |_bytes: &[u8],
             _context: &TargetLoaderContext<'_>|
             -> std::result::Result<bool, String> { panic!("loader must not run") };
        let base: Value = serde_json::from_slice(&fixture()).unwrap();
        for (field, value, expected) in [
            (
                "algorithm",
                "other",
                ErrorCode::UnsupportedSignatureAlgorithm,
            ),
            ("signatureBase64", "not base64", ErrorCode::InvalidBase64),
            ("signatureBase64", "AA==", ErrorCode::InvalidSchema),
            ("keyId", "", ErrorCode::InvalidIdentity),
        ] {
            let mut envelope = base.clone();
            envelope["signatures"][0][field] = serde_json::json!(value);
            let bytes = development_test_transport(&envelope);
            assert_eq!(
                verify_portable_package_with_signature_policy(
                    &bytes,
                    &profile(&loader),
                    SignaturePolicy::DevelopmentBypass
                )
                .unwrap_err()
                .code,
                expected
            );
        }
        let mut envelope = base;
        let signature = envelope["signatures"][0].clone();
        envelope["signatures"]
            .as_array_mut()
            .unwrap()
            .push(signature);
        let bytes = development_test_transport(&envelope);
        assert_eq!(
            verify_portable_package_with_signature_policy(
                &bytes,
                &profile(&loader),
                SignaturePolicy::DevelopmentBypass
            )
            .unwrap_err()
            .code,
            ErrorCode::DuplicateSignature
        );
        let mut current = profile(&loader);
        current.limits.max_signatures = 1;
        assert_eq!(
            verify_portable_package_with_signature_policy(
                &bytes,
                &current,
                SignaturePolicy::DevelopmentBypass
            )
            .unwrap_err()
            .code,
            ErrorCode::SignatureCount
        );
    }

    fn development_test_transport(envelope: &Value) -> Vec<u8> {
        let mut bytes = canonical_json(envelope, VerifierLimits::default()).unwrap();
        bytes.push(b'\n');
        bytes
    }

    #[test]
    fn tampered_transport_never_reaches_loader() {
        let mut bytes = fixture();
        let marker = b"\"payloadSha256\":\"";
        let position = bytes
            .windows(marker.len())
            .position(|window| window == marker)
            .unwrap()
            + marker.len();
        bytes[position] = if bytes[position] == b'0' { b'1' } else { b'0' };
        let loader =
            |_bytes: &[u8],
             _context: &TargetLoaderContext<'_>|
             -> std::result::Result<bool, String> { panic!("loader must not run") };
        assert_eq!(
            verify_portable_package(&bytes, &profile(&loader))
                .unwrap_err()
                .code,
            ErrorCode::DigestMismatch
        );
    }

    #[test]
    fn revoked_and_untrusted_keys_fail_closed() {
        let bytes = fixture();
        let loader = |_bytes: &[u8],
                      _context: &TargetLoaderContext<'_>|
         -> std::result::Result<bool, String> { Ok(true) };
        let mut revoked_profile = profile(&loader);
        let revoked = Box::leak(Box::new(vec!["test-current-2026".into()]));
        revoked_profile.revoked_key_ids = revoked;
        assert_eq!(
            verify_portable_package(&bytes, &revoked_profile)
                .unwrap_err()
                .code,
            ErrorCode::SigningKeyRevoked
        );
        let mut untrusted_profile = profile(&loader);
        let keys = Box::leak(Box::new(vec![TrustedKey {
            key_id: "other".into(),
            public_key: public_key(),
        }]));
        untrusted_profile.trusted_keys = keys;
        assert_eq!(
            verify_portable_package(&bytes, &untrusted_profile)
                .unwrap_err()
                .code,
            ErrorCode::UntrustedSignature
        );
    }

    #[test]
    fn abi_binding_and_capability_mismatches_fail_before_loader() {
        let bytes = fixture();
        let loader =
            |_bytes: &[u8],
             _context: &TargetLoaderContext<'_>|
             -> std::result::Result<bool, String> { panic!("loader must not run") };
        let mut abi = profile(&loader);
        abi.supported_runtime_abis =
            Box::leak(Box::new(strings(&["GhostFlow/framed-scan-abi-v2"])));
        assert_eq!(
            verify_portable_package(&bytes, &abi).unwrap_err().code,
            ErrorCode::UnsupportedRuntimeAbi
        );
        let mut binding = profile(&loader);
        binding.expected_binding_revision = "other-binding";
        assert_eq!(
            verify_portable_package(&bytes, &binding).unwrap_err().code,
            ErrorCode::BindingRevisionMismatch
        );
        let mut capability = profile(&loader);
        capability.available_capabilities = Box::leak(Box::new(vec![capabilities().remove(0)]));
        assert_eq!(
            verify_portable_package(&bytes, &capability)
                .unwrap_err()
                .code,
            ErrorCode::MissingCapability
        );
    }

    #[test]
    fn target_loader_must_explicitly_accept_bytecode() {
        let bytes = fixture();
        let reject = |_bytes: &[u8],
                      _context: &TargetLoaderContext<'_>|
         -> std::result::Result<bool, String> { Ok(false) };
        assert_eq!(
            verify_portable_package(&bytes, &profile(&reject))
                .unwrap_err()
                .code,
            ErrorCode::BytecodeRejected
        );
    }

    #[test]
    fn signed_unsupported_bytecode_version_fails_before_loader() {
        let bytes = fixture_for("unsupported-bytecode-version");
        let loader =
            |_bytes: &[u8],
             _context: &TargetLoaderContext<'_>|
             -> std::result::Result<bool, String> { panic!("loader must not run") };
        assert_eq!(
            verify_portable_package(&bytes, &profile(&loader))
                .unwrap_err()
                .code,
            ErrorCode::UnsupportedBytecodeVersion
        );
    }

    #[test]
    fn signed_gfb22_lifecycle_package_matches_core_descriptor_and_manifest() {
        let loader = |_bytes: &[u8],
                      _context: &TargetLoaderContext<'_>|
         -> std::result::Result<bool, String> { Ok(true) };
        let verified =
            verify_portable_package(&fixture_for("restart-lifecycle-valid"), &profile(&loader))
                .unwrap();
        let bytecode = verified.bytecode_copy();
        assert_eq!(&bytecode[4..6], &[22, 0]);
        let module = ghostflow_core::Module::load(&bytecode).unwrap();
        assert!(matches!(module.bytecode_format_version(), 1..=4 | 11 | 18));
        let lifecycle = module.lifecycle().unwrap();
        assert_eq!(lifecycle.restart_reason_input, "restart_reason");
        assert_eq!(lifecycle.restart_event_input, "restart_event");
        assert_eq!(lifecycle.restart_reason_members[4], "Unknown");

        let error = verify_portable_package(
            &fixture_for("restart-lifecycle-manifest-tamper"),
            &profile(&loader),
        )
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::ManifestMismatch);
        assert!(error.message.contains("lifecycle metadata"));
    }

    #[test]
    fn signed_gfb10_is_rejected_before_the_native_target_loader() {
        let bytes = fixture_for("gfb10-valid");
        let loader = |_: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
            panic!("retired GFB10 must not reach the target loader")
        };
        let capabilities = vec![Capability {
            kind: "actuator".into(),
            name: "due".into(),
            value_type: "bool".into(),
        }];
        let formats = strings(&["GhostFlow/control-v9"]);
        let context_abis = strings(&["GhostFlow/context-scan-abi-v1"]);
        let mut current = profile(&loader);
        current.available_capabilities = &capabilities;
        current.supported_manifest_formats = &formats;
        current.supported_runtime_abis = &context_abis;
        current.expected_compiler_revision = "gfb10-package-test";
        current.expected_binding_revision = "gfb10-package-test-binding";
        let error = verify_portable_package(&bytes, &current).unwrap_err();
        assert_eq!(error.code, ErrorCode::UnsupportedBytecodeVersion);
    }

    #[test]
    fn signed_gfb11_scalar_config_periodic_reaches_loader_and_rejects_substitution() {
        let accept = |bytes: &[u8],
                      context: &TargetLoaderContext<'_>|
         -> std::result::Result<bool, String> {
            assert_eq!(u16::from_le_bytes([bytes[4], bytes[5]]), 11);
            assert_eq!(context.manifest["format"], "GhostFlow/control-v10");
            assert_eq!(context.manifest["schedules"][0]["kind"], "periodic");
            Ok(true)
        };
        let mut current = profile(&accept);
        let capabilities = vec![Capability {
            kind: "actuator".into(),
            name: "due".into(),
            value_type: "bool".into(),
        }];
        current.available_capabilities = &capabilities;
        verify_portable_package(&fixture_for("gfb11-periodic-valid"), &current).unwrap();
        verify_portable_package(&fixture_for("gfb11-periodic-fixed-valid"), &current).unwrap();

        let reject_loader =
            |_: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
                panic!("mismatched Periodic package must reject before target loader")
            };
        current.target_loader = &reject_loader;
        for scenario in [
            "missing-schedule",
            "duplicate-schedule",
            "wrong-site",
            "wrong-name",
            "wrong-config-id",
            "wrong-config-name",
            "wrong-initial",
            "fixed-wrong-initial",
            "fixed-fake-config",
            "wrong-anchor",
            "wrong-gap",
            "wrong-clock",
            "wrong-when",
            "extra-policy",
            "wrong-kind",
            "extra-signal",
        ] {
            let error = verify_portable_package(
                &fixture_for(&format!("gfb11-periodic-{scenario}")),
                &current,
            )
            .unwrap_err();
            assert_eq!(
                error.code,
                ErrorCode::ManifestMismatch,
                "{scenario}: {error:?}"
            );
        }
    }

    #[test]
    fn signed_current_profiles_preserve_int_capability_identity() {
        for version in 1..=3 {
            let bytes = fixture_for(&format!("profile-{version}"));
            let loader =
                |bytes: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
                    assert_eq!(u16::from_le_bytes([bytes[4], bytes[5]]), version);
                    Ok(true)
                };
            let mut capabilities = capabilities();
            capabilities.truncate(2);
            let manifests = strings(&["GhostFlow/control-v1", "GhostFlow/control-v4"]);
            if version >= 2 {
                capabilities[0].value_type = "int".into();
            }
            let mut current = profile(&loader);
            current.available_capabilities = &capabilities;
            current.supported_manifest_formats = &manifests;
            let verified = verify_portable_package(&bytes, &current).unwrap();
            assert_eq!(
                u16::from_le_bytes([verified.bytecode_copy()[4], verified.bytecode_copy()[5]]),
                version
            );
        }
    }

    #[test]
    fn signed_descriptor_mismatches_and_unknown_headers_fail_before_loader() {
        for (scenario, code) in [
            ("version-mismatch-1", "bytecode-version-mismatch"),
            ("version-mismatch-2", "bytecode-version-mismatch"),
            ("unsupported-header", "unsupported-bytecode-version"),
        ] {
            let bytes = fixture_for(scenario);
            let loader =
                |_: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
                    panic!("loader must not run")
                };
            assert_eq!(
                verify_portable_package(&bytes, &profile(&loader))
                    .unwrap_err()
                    .code
                    .as_str(),
                code
            );
        }
    }

    #[test]
    fn signed_quantity_descriptors_require_exact_canonical_units_before_loading() {
        let capabilities: Vec<_> = (0..17)
            .flat_map(|index| {
                [
                    Capability {
                        kind: "sensor".into(),
                        name: format!("input_{index}"),
                        value_type: "number".into(),
                    },
                    Capability {
                        kind: "actuator".into(),
                        name: format!("output_{index}"),
                        value_type: "number".into(),
                    },
                ]
            })
            .chain([
                Capability {
                    kind: "sensor".into(),
                    name: "enabled".into(),
                    value_type: "bool".into(),
                },
                Capability {
                    kind: "sensor".into(),
                    name: "probe".into(),
                    value_type: "number".into(),
                },
            ])
            .collect();
        let accept =
            |_: &[u8], context: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
                assert_eq!(context.manifest["sensors"].as_array().unwrap().len(), 19);
                assert_eq!(context.manifest["sensors"][0]["canonicalUnit"], "K");
                assert_eq!(context.manifest["sensors"][16]["canonicalUnit"], "pH");
                Ok(true)
            };
        let mut current = profile(&accept);
        current.available_capabilities = &capabilities;
        verify_portable_package(&fixture_for("quantity-valid"), &current).unwrap();
        let reject_loader =
            |_: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
                panic!("invalid units must reject before loader")
            };
        current.target_loader = &reject_loader;
        for scenario in [
            "quantity-missing-unit",
            "quantity-wrong-unit",
            "quantity-extra-field",
            "quantity-wrong-type",
            "quantity-scalar-unit",
            "quantity-sensor-unit",
            "quantity-config-unit",
            "quantity-scalar-config-unit",
        ] {
            let error = verify_portable_package(&fixture_for(scenario), &current).unwrap_err();
            assert_eq!(
                error.code,
                ErrorCode::ManifestMismatch,
                "{scenario}: {error:?}"
            );
        }
    }

    #[test]
    fn time_config_values_reject_invalid_numeric_representations() {
        for (nominal, maximum) in [
            ("Date", 2932896_f64),
            ("TimeOfDay", 86399999_f64),
            ("DateTime", 253402300799999_f64),
        ] {
            let mut manifest = serde_json::json!({
                "format": "GhostFlow/control-v1", "name": "Times", "bytecodeSha256": "digest",
                "inputs": [], "outputs": [], "sensors": [], "schedules": [], "timers": [], "signals": [],
                "configs": [{"name": "value", "type": nominal, "value": 0}]
            });
            for valid in [0.0, maximum] {
                manifest["configs"][0]["value"] = serde_json::json!(valid);
                verify_manifest(&manifest, "GhostFlow/control-v1", "digest", &[]).unwrap();
            }
            for invalid in [
                serde_json::json!(-1),
                serde_json::json!(0.5),
                serde_json::json!(maximum + 1.0),
                serde_json::json!("0"),
                Value::Null,
            ] {
                manifest["configs"][0]["value"] = invalid;
                assert_eq!(
                    verify_manifest(&manifest, "GhostFlow/control-v1", "digest", &[])
                        .unwrap_err()
                        .code,
                    ErrorCode::ManifestMismatch
                );
            }
        }
    }

    #[test]
    fn int_config_values_bounds_and_grid_are_exact() {
        let manifest = serde_json::json!({
            "format":"GhostFlow/control-v4", "name":"Ints", "bytecodeSha256":"digest",
            "inputs":[], "outputs":[], "sensors":[], "signals":[], "schedules":[], "timers":[],
            "configs":[{"name":"count", "type":"Int", "value":1,
                "settings":{"min":-2147483648_i64, "max":2147483647_i64, "step":1, "access":"operator"}}]
        });
        verify_manifest(&manifest, "GhostFlow/control-v4", "digest", &[]).unwrap();
        for value in [-2147483648_i64, 2147483647] {
            let mut valid = manifest.clone();
            valid["configs"][0]["value"] = serde_json::json!(value);
            verify_manifest(&valid, "GhostFlow/control-v4", "digest", &[]).unwrap();
        }
        for field in ["value", "min", "max", "step"] {
            for invalid in [
                serde_json::json!(0.5),
                serde_json::json!(2147483648_i64),
                serde_json::json!(-2147483649_i64),
                serde_json::json!("1"),
                Value::Null,
            ] {
                let mut bad = manifest.clone();
                if field == "value" {
                    bad["configs"][0][field] = invalid;
                } else {
                    bad["configs"][0]["settings"][field] = invalid;
                }
                assert_eq!(
                    verify_manifest(&bad, "GhostFlow/control-v4", "digest", &[])
                        .unwrap_err()
                        .code,
                    ErrorCode::ManifestMismatch,
                    "{field}"
                );
            }
        }
        for settings in [
            serde_json::json!({"min":0,"max":2147483647,"step":2147483647,"access":"operator"}),
            serde_json::json!({"min":2,"max":1,"step":1,"access":"operator"}),
            serde_json::json!({"min":0,"max":2,"step":0,"access":"operator"}),
            serde_json::json!({"min":0,"max":2,"step":-1,"access":"operator"}),
            serde_json::json!({"min":1,"max":4,"step":2,"access":"operator"}),
            serde_json::json!({"min":0,"max":2,"step":1,"access":"operator","stepType":"Int"}),
        ] {
            let mut bad = manifest.clone();
            bad["configs"][0]["settings"] = settings;
            assert_eq!(
                verify_manifest(&bad, "GhostFlow/control-v4", "digest", &[])
                    .unwrap_err()
                    .code,
                ErrorCode::ManifestMismatch
            );
        }
        let mut wide = manifest.clone();
        wide["configs"][0]["value"] = serde_json::json!(2147483646);
        wide["configs"][0]["settings"] = serde_json::json!({"min":-2147483648_i64,"max":2147483646,"step":2147483647,"access":"operator"});
        verify_manifest(&wide, "GhostFlow/control-v4", "digest", &[]).unwrap();
        for access in ["operator", "designer"] {
            let mut metadata = manifest.clone();
            metadata["configs"][0]["settings"]["access"] = serde_json::json!(access);
            metadata["configs"][0]["settings"]["apply"] = serde_json::json!("stopped");
            metadata["configs"][0]["settings"]["label"] = serde_json::json!("🌿".repeat(64));
            verify_manifest(&metadata, "GhostFlow/control-v4", "digest", &[]).unwrap();
        }
        let mut plain = manifest.clone();
        plain["configs"][0]
            .as_object_mut()
            .unwrap()
            .remove("settings");
        verify_manifest(&plain, "GhostFlow/control-v4", "digest", &[]).unwrap();
    }

    #[test]
    fn signed_int_settings_reject_invalid_domains_and_grid_before_loader() {
        let capabilities = [Capability {
            kind: "actuator".into(),
            name: "count".into(),
            value_type: "int".into(),
        }];
        let called = std::cell::Cell::new(false);
        let accept = |bytes: &[u8],
                      context: &TargetLoaderContext<'_>|
         -> std::result::Result<bool, String> {
            called.set(true);
            for (index, expected) in [-2147483648_i64, 2147483647, 2147483646, 0, 0]
                .into_iter()
                .enumerate()
            {
                assert_eq!(
                    context.manifest["configs"][index]["value"].as_i64(),
                    Some(expected)
                );
                assert!(context.manifest["configs"][index]["settings"]
                    .get("stepType")
                    .is_none());
            }
            ghostflow_core::Module::load(bytes)
                .map(|_| true)
                .map_err(|error| error.to_string())
        };
        let mut current = profile(&accept);
        current.available_capabilities = &capabilities;
        let formats = strings(&["GhostFlow/control-v10"]);
        current.supported_manifest_formats = &formats;
        verify_portable_package(&fixture_for("int-settings-valid"), &current).unwrap();
        assert!(called.get());
        called.set(false);
        let reject = |_: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
            called.set(true);
            Ok(true)
        };
        current.target_loader = &reject;
        let mut scenarios = Vec::new();
        for field in ["value", "min", "max", "step"] {
            for kind in [
                "fraction",
                "underflow",
                "overflow",
                "string",
                "null",
                "missing",
            ] {
                scenarios.push(format!("int-settings-{field}-{kind}"));
            }
        }
        scenarios.extend(
            [
                "step-zero",
                "step-negative",
                "inverted",
                "default-grid",
                "max-grid",
                "outside-range",
                "extra-step-type",
                "plain-invalid",
                "access-missing",
                "access-invalid",
                "access-null",
                "apply-live",
                "apply-null",
                "label-empty",
                "label-long",
                "label-surrogates",
                "label-number",
                "unknown-key",
                "object-null",
            ]
            .map(|case| format!("int-settings-{case}")),
        );
        for scenario in scenarios {
            let error = match verify_portable_package(&fixture_for(&scenario), &current) {
                Err(error) => error,
                Ok(_) => panic!("{scenario}: invalid signed Int settings accepted"),
            };
            assert_eq!(
                error.code,
                ErrorCode::ManifestMismatch,
                "{scenario}: {error:?}"
            );
            assert!(!called.get(), "{scenario} reached target loader");
        }
    }

    #[test]
    fn signed_rolling_policy_requires_the_owner_abi_and_exact_bytecode() {
        use ghostflow_core::rolling_output_policy::RollingOutputProgram;
        let called = std::cell::Cell::new(false);
        let accept = |bytes: &[u8],
                      _: &TargetLoaderContext<'_>|
         -> std::result::Result<bool, String> {
            called.set(true);
            assert!(ghostflow_core::Module::load(bytes).is_err());
            let program = RollingOutputProgram::load(bytes).map_err(|error| error.to_string())?;
            assert_eq!(program.descriptor().output, "pump");
            assert_eq!(program.descriptor().limit_ms, 30_000);
            Ok(true)
        };
        let mut current = profile(&accept);
        let formats = strings(&["GhostFlow/control-v29"]);
        current.supported_manifest_formats = &formats;
        let candidate = fixture_for("rolling-output-valid");
        assert_eq!(
            verify_portable_package(&candidate, &current)
                .unwrap_err()
                .code,
            ErrorCode::UnsupportedRuntimeAbi
        );
        assert!(!called.get());
        let abis = strings(&["GhostFlow/rolling-output-owner-abi-v1"]);
        current.supported_runtime_abis = &abis;
        verify_portable_package(&candidate, &current).unwrap();
        assert!(called.replace(false));
        let altered = fixture_for("rolling-output-descriptor");
        assert_eq!(
            verify_portable_package(&altered, &current)
                .unwrap_err()
                .code,
            ErrorCode::ManifestMismatch
        );
        assert!(!called.get());
    }

    #[test]
    fn signed_solar_pulse_binds_descriptors_and_predicates_before_loader() {
        let called = std::cell::Cell::new(false);
        let accept =
            |bytes: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
                called.set(true);
                Ok(ghostflow_core::Module::load(bytes).is_ok())
            };
        let mut current = profile(&accept);
        let formats = strings(&["GhostFlow/control-v15"]);
        current.supported_manifest_formats = &formats;
        verify_portable_package(&fixture_for("solar-pulse-valid"), &current).unwrap();
        assert!(called.replace(false));
        for scenario in ["solar-pulse-extended-valid", "solar-pulse-multi-valid"] {
            verify_portable_package(&fixture_for(scenario), &current).unwrap();
            assert!(called.replace(false));
        }
        for scenario in [
            "solar-pulse-descriptor",
            "solar-pulse-predicate",
            "solar-pulse-extended-clock",
            "solar-pulse-extended-fallback",
        ] {
            let error = verify_portable_package(&fixture_for(scenario), &current).unwrap_err();
            assert_eq!(
                error.code,
                ErrorCode::ManifestMismatch,
                "{scenario}: {error:?}"
            );
            assert!(!called.get(), "{scenario} reached target loader");
        }
    }

    #[test]
    fn signed_config_stream_package_binds_manifest_and_context_abi_before_loader() {
        let reject = |_: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
            panic!("inconsistent signed config package must reject before target loader")
        };
        let mut current = profile(&reject);
        let capabilities = vec![Capability {
            kind: "actuator".into(),
            name: "count".into(),
            value_type: "int".into(),
        }];
        current.available_capabilities = &capabilities;
        for scenario in [
            "int-settings-bytecode-mismatch",
            "int-settings-context-abi-mismatch",
        ] {
            assert_eq!(
                verify_portable_package(&fixture_for(scenario), &current)
                    .unwrap_err()
                    .code,
                ErrorCode::ManifestMismatch,
                "{scenario}"
            );
        }
    }

    #[test]
    fn signed_config_stream_with_elapsed_timer_preserves_native_execution() {
        let accept = |bytes: &[u8],
                      context: &TargetLoaderContext<'_>|
         -> std::result::Result<bool, String> {
            assert_eq!(context.manifest["timers"][0]["name"], "age");
            let module = ghostflow_core::Module::load(bytes).map_err(|e| e.to_string())?;
            let mut runtime = ghostflow_core::Runtime::new(4);
            runtime.install(module, false);
            runtime
                .add_capability(ghostflow_core::Capability {
                    kind: "actuator".into(),
                    name: "pump".into(),
                    value_type: ghostflow_core::Type::Bool,
                })
                .map_err(|e| e.to_string())?;
            runtime
                .activate_with_context(&ghostflow_core::context_runtime::Activation {
                    boot_epoch: 1,
                    terminal_capacity: 16,
                    bindings: vec![],
                })
                .map_err(|e| e.to_string())?;
            for (mono, expected) in [(0, true), (2_000, false)] {
                for (name, value) in [
                    ("__gf_sensor_value_start", ghostflow_core::Value::Bool(true)),
                    ("__gf_sensor_ok_start", ghostflow_core::Value::Bool(true)),
                    (
                        "__gf_sensor_fault_start",
                        ghostflow_core::Value::Number(0.0),
                    ),
                    ("__gf_now_ms", ghostflow_core::Value::Number(mono as f64)),
                    ("__gf_time_epoch", ghostflow_core::Value::Number(1.0)),
                ] {
                    runtime.set_input(name, value).map_err(|e| e.to_string())?;
                }
                let record = runtime
                    .tick_with_context(
                        ghostflow_core::schedule_clock::ClockSnapshot {
                            boot_epoch: 1,
                            monotonic_ms: mono,
                            wall_ms: None,
                            uncertainty_ms: None,
                            trust: ghostflow_core::schedule_clock::ClockTrust::Unknown(
                                "not-required",
                            ),
                            source_revision: None,
                        },
                        &ghostflow_core::context_runtime::Facts {
                            solars: vec![],
                            natural: vec![],
                            schedules: vec![],
                            settings: None,
                            accounting: vec![],
                            scheduled_dates: vec![],
                            local_weekdays: vec![],
                        },
                    )
                    .map_err(|e| e.to_string())?;
                assert_eq!(
                    record.safe_intents["pump"],
                    ghostflow_core::Value::Bool(expected)
                );
            }
            Ok(true)
        };
        let mut current = profile(&accept);
        let capabilities = [
            Capability {
                kind: "actuator".into(),
                name: "pump".into(),
                value_type: "bool".into(),
            },
            Capability {
                kind: "sensor".into(),
                name: "start".into(),
                value_type: "bool".into(),
            },
        ];
        current.available_capabilities = &capabilities;
        verify_portable_package(&fixture_for("config-timer-valid"), &current).unwrap();
    }

    #[test]
    fn time_config_settings_preserve_nominal_step_and_grid() {
        for (nominal, maximum, step_type, step_maximum) in [
            ("Date", 2932896_f64, "Int", 2147483647_f64),
            ("TimeOfDay", 86399999_f64, "Duration", 9007199254740991_f64),
            (
                "DateTime",
                253402300799999_f64,
                "Duration",
                9007199254740991_f64,
            ),
        ] {
            let mut manifest = serde_json::json!({
                "format": "GhostFlow/control-v1", "name": "Times", "bytecodeSha256": "digest",
                "inputs": [], "outputs": [], "sensors": [], "schedules": [], "timers": [], "signals": [],
                "configs": [{"name": "value", "type": nominal, "value": 1,
                    "settings": {"min": 0, "max": maximum, "step": 1, "stepType": step_type}}]
            });
            verify_manifest(&manifest, "GhostFlow/control-v1", "digest", &[]).unwrap();
            let valid = manifest["configs"][0]["settings"].clone();
            for (field, invalid) in [
                ("min", serde_json::json!(-1)),
                ("max", serde_json::json!(maximum + 1.0)),
                ("min", serde_json::json!(2)),
                ("max", serde_json::json!(0)),
                ("step", serde_json::json!(2)),
                ("step", serde_json::json!(0)),
                ("step", serde_json::json!(0.5)),
                ("step", serde_json::json!(step_maximum + 1.0)),
                ("min", serde_json::json!("0")),
                ("stepType", serde_json::json!("Number")),
                ("stepType", Value::Null),
            ] {
                manifest["configs"][0]["settings"] = valid.clone();
                manifest["configs"][0]["settings"][field] = invalid;
                assert_eq!(
                    verify_manifest(&manifest, "GhostFlow/control-v1", "digest", &[])
                        .unwrap_err()
                        .code,
                    ErrorCode::ManifestMismatch,
                    "{nominal}.{field}"
                );
            }
            manifest["configs"][0]["value"] = serde_json::json!(0);
            manifest["configs"][0]["settings"] =
                serde_json::json!({"min": 0, "max": 3, "step": 2, "stepType": step_type});
            assert_eq!(
                verify_manifest(&manifest, "GhostFlow/control-v1", "digest", &[])
                    .unwrap_err()
                    .code,
                ErrorCode::ManifestMismatch
            );
        }
    }

    #[test]
    fn signed_time_descriptors_require_integral_bounded_configs_before_loading() {
        let capabilities: Vec<_> = (0..3)
            .flat_map(|index| {
                ["sensor", "actuator"].map(|kind| Capability {
                    kind: kind.into(),
                    name: format!(
                        "{}_{index}",
                        if kind == "sensor" { "input" } else { "output" }
                    ),
                    value_type: "number".into(),
                })
            })
            .collect();
        let accept =
            |_: &[u8], context: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
                for (index, nominal) in ["Date", "TimeOfDay", "DateTime"].iter().enumerate() {
                    assert_eq!(context.manifest["sensors"][index]["type"], *nominal);
                    assert!(context.manifest["sensors"][index]
                        .get("canonicalUnit")
                        .is_none());
                }
                for (index, value) in [0_u64, 2932896, 0, 86399999, 0, 253402300799999]
                    .iter()
                    .enumerate()
                {
                    assert_eq!(
                        context.manifest["configs"][index]["value"].as_u64(),
                        Some(*value)
                    );
                }
                Ok(true)
            };
        let mut current = profile(&accept);
        current.available_capabilities = &capabilities;
        let formats = strings(&["GhostFlow/control-v10"]);
        current.supported_manifest_formats = &formats;
        verify_portable_package(&fixture_for("time-valid"), &current).unwrap();
        let reject_loader =
            |_: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
                panic!("invalid time metadata must reject before loader")
            };
        current.target_loader = &reject_loader;
        let mut scenarios = vec![
            "time-port-unit".to_owned(),
            "time-config-unit".to_owned(),
            "time-wrong-type".to_owned(),
            "time-config-string".to_owned(),
            "time-config-null".to_owned(),
            "time-config-missing".to_owned(),
            "time-settings-step-type".to_owned(),
            "time-settings-missing-step-type".to_owned(),
            "time-settings-step-overflow".to_owned(),
            "time-settings-grid".to_owned(),
            "time-settings-range".to_owned(),
        ];
        for index in 0..3 {
            for kind in ["negative", "fractional", "overflow"] {
                scenarios.push(format!("time-config-{index}-{kind}"));
            }
        }
        for scenario in scenarios {
            let error = verify_portable_package(&fixture_for(&scenario), &current).unwrap_err();
            assert_eq!(
                error.code,
                ErrorCode::ManifestMismatch,
                "{scenario}: {error:?}"
            );
        }
    }

    #[test]
    fn signed_canonical_input_quality_metadata_rejects_before_loader() {
        let called = std::cell::Cell::new(false);
        let loader =
            |bytes: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
                called.set(true);
                ghostflow_core::Module::load(bytes)
                    .map(|_| true)
                    .map_err(|error| error.to_string())
            };
        let formats = strings(&["GhostFlow/control-v4"]);
        let capabilities = vec![
            Capability {
                kind: "sensor".into(),
                name: "count".into(),
                value_type: "int".into(),
            },
            Capability {
                kind: "sensor".into(),
                name: "observation".into(),
                value_type: "bool".into(),
            },
            Capability {
                kind: "actuator".into(),
                name: "total".into(),
                value_type: "int".into(),
            },
        ];
        let mut current = profile(&loader);
        current.available_capabilities = &capabilities;
        current.supported_manifest_formats = &formats;
        current.expected_compiler_revision = "issue531-candidate";
        current.expected_binding_revision = "canonical-input-quality-v1";
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        for scenario in [
            "valid",
            "fractional-bound",
            "outside-bound",
            "exact-filter",
            "recovery",
            "bool-range",
            "optional",
            "partial-identity",
        ] {
            called.set(false);
            let fixture = Command::new("node")
                .arg(root.join("tests/native-input-quality-package-fixture.mjs"))
                .arg(scenario)
                .current_dir(&root)
                .output()
                .unwrap();
            assert!(
                fixture.status.success(),
                "fixture {scenario}: {}",
                String::from_utf8_lossy(&fixture.stderr)
            );
            let result = verify_portable_package(&fixture.stdout, &current);
            if scenario == "valid" {
                let verified = result.unwrap();
                assert!(called.get());
                let mut runtime = ghostflow_core::Runtime::new(4);
                runtime.install(
                    ghostflow_core::Module::load(&verified.bytecode_copy()).unwrap(),
                    false,
                );
                runtime
                    .add_capability(ghostflow_core::Capability::new(
                        "actuator",
                        "total",
                        ghostflow_core::Type::Int,
                    ))
                    .unwrap();
                runtime.activate().unwrap();
                for (good, expected) in [(true, 2147483647), (false, -7)] {
                    for (name, value) in [
                        (
                            "__gf_sensor_value_observation",
                            ghostflow_core::Value::Bool(false),
                        ),
                        (
                            "__gf_sensor_ok_observation",
                            ghostflow_core::Value::Bool(true),
                        ),
                        (
                            "__gf_sensor_fault_observation",
                            ghostflow_core::Value::Number(0.0),
                        ),
                        (
                            "__gf_sensor_value_count",
                            ghostflow_core::Value::Int(2147483647),
                        ),
                        ("__gf_sensor_ok_count", ghostflow_core::Value::Bool(good)),
                        (
                            "__gf_sensor_fault_count",
                            ghostflow_core::Value::Number(if good { 0.0 } else { 2.0 }),
                        ),
                    ] {
                        runtime.set_input(name, value).unwrap();
                    }
                    assert_eq!(
                        runtime.tick().unwrap().safe_intents["total"],
                        ghostflow_core::Value::Int(expected)
                    );
                }
            } else {
                assert_eq!(
                    result.unwrap_err().code,
                    ErrorCode::ManifestMismatch,
                    "{scenario}"
                );
                assert!(!called.get(), "malformed {scenario} reached target loader");
            }
        }
    }

    #[test]
    fn sensor_conditioning_domains_preserve_exact_payloads() {
        let sensor = serde_json::json!({
            "name":"reading", "type":"Int", "sampleMs":null, "staleMs":null,
            "recoverSamples":null, "window":null, "filter":null,
            "validMin":null, "validMax":null,
            "valueInput":"__gf_sensor_value_reading", "okInput":"__gf_sensor_ok_reading",
            "faultInput":"__gf_sensor_fault_reading"
        });
        for (payload, minimum, maximum) in [
            ("Int", -2147483648.0, 2147483647.0),
            ("Duration", 0.0, 9007199254740991.0),
            ("Date", 0.0, 2932896.0),
            ("TimeOfDay", 0.0, 86399999.0),
            ("DateTime", 0.0, 253402300799999.0),
        ] {
            let mut valid = sensor.clone();
            valid["type"] = serde_json::json!(payload);
            valid["validMin"] = serde_json::json!(minimum);
            valid["validMax"] = serde_json::json!(maximum);
            verify_sensor_conditioning(valid.as_object().unwrap(), "sensor").unwrap();
            for bound in [minimum - 1.0, maximum + 1.0, 0.5] {
                let mut bad = valid.clone();
                bad["validMin"] = serde_json::json!(bound);
                assert_eq!(
                    verify_sensor_conditioning(bad.as_object().unwrap(), "sensor")
                        .unwrap_err()
                        .code,
                    ErrorCode::ManifestMismatch
                );
            }
            for filter in ["median", "moving_average", "ema"] {
                let mut bad = valid.clone();
                bad["filter"] = serde_json::json!(filter);
                bad["window"] = serde_json::json!(1);
                assert!(verify_sensor_conditioning(bad.as_object().unwrap(), "sensor").is_err());
            }
        }
        for (field, value) in [
            ("sampleMs", serde_json::json!(0)),
            ("staleMs", serde_json::json!(0.5)),
            ("recoverSamples", serde_json::json!(32)),
            ("optional", serde_json::json!(1)),
            ("window", serde_json::json!(3)),
            ("alpha", serde_json::json!(0.5)),
            (
                "samplePresentInput",
                serde_json::json!("__gf_sensor_sample_present_reading"),
            ),
            ("valueInput", serde_json::json!("__gf_sensor_value_other")),
        ] {
            let mut bad = sensor.clone();
            bad[field] = value;
            assert!(
                verify_sensor_conditioning(bad.as_object().unwrap(), "sensor").is_err(),
                "{field}"
            );
        }
        let mut bool_bounds = sensor.clone();
        bool_bounds["type"] = serde_json::json!("Bool");
        bool_bounds["validMin"] = serde_json::json!(0.2);
        bool_bounds["validMax"] = serde_json::json!(0.8);
        assert!(verify_sensor_conditioning(bool_bounds.as_object().unwrap(), "sensor").is_err());
        let mut sample = sensor.clone();
        for (field, role) in SAMPLE_INPUTS {
            sample[field] = serde_json::json!(format!("__gf_sensor_sample_{role}_reading"));
        }
        sample["optional"] = serde_json::json!(true);
        sample["recoverSamples"] = serde_json::json!(31);
        verify_sensor_conditioning(sample.as_object().unwrap(), "sensor").unwrap();
        sample["sampleIdInput"] = serde_json::json!("__gf_sensor_sample_id_other");
        assert!(verify_sensor_conditioning(sample.as_object().unwrap(), "sensor").is_err());
    }

    #[test]
    fn sensor_conditioning_approximate_filters_remain_explicit() {
        let sensor = serde_json::json!({
            "name":"reading", "type":"Number", "sampleMs":1000, "staleMs":3000,
            "recoverSamples":2, "window":3, "filter":"median", "validMin":-100, "validMax":100,
            "valueInput":"__gf_sensor_value_reading", "okInput":"__gf_sensor_ok_reading",
            "faultInput":"__gf_sensor_fault_reading"
        });
        verify_sensor_conditioning(sensor.as_object().unwrap(), "sensor").unwrap();
        let mut average = sensor.clone();
        average["filter"] = serde_json::json!("moving_average");
        average["window"] = serde_json::json!(2);
        verify_sensor_conditioning(average.as_object().unwrap(), "sensor").unwrap();
        let mut ema = sensor.clone();
        ema["filter"] = serde_json::json!("ema");
        ema["window"] = serde_json::json!(1);
        ema["alpha"] = serde_json::json!(0.25);
        verify_sensor_conditioning(ema.as_object().unwrap(), "sensor").unwrap();
        for (field, value) in [
            ("window", serde_json::json!(2)),
            ("alpha", serde_json::json!(0)),
            ("alpha", serde_json::json!(1.1)),
        ] {
            let mut bad = ema.clone();
            bad[field] = value;
            assert!(verify_sensor_conditioning(bad.as_object().unwrap(), "sensor").is_err());
        }
        let mut median = sensor.clone();
        median["window"] = serde_json::json!(2);
        assert!(verify_sensor_conditioning(median.as_object().unwrap(), "sensor").is_err());
    }

    #[test]
    fn hold_last_manifest_domains_and_private_roles_are_strict() {
        let mut descriptor = serde_json::json!({
            "kind":"hold-last", "name":"held", "payloadType":"Number",
            "errorType":"SensorFault", "quality":"measured", "sourceMode":"sample",
            "forAtMostMs":2000, "clockInput":"__gf_now_ms",
            "sources":[{"name":"probe", "tag":7, "states":{
                "lastEpoch":"__gf_hold_last_source_epoch_held_7",
                "lastId":"__gf_hold_last_source_id_held_7"
            }}], "states":{}
        });
        let roles = [
            ("available", "available"),
            ("value", "value"),
            ("heldSourceTag", "held_source_tag"),
            ("heldEpoch", "held_epoch"),
            ("heldId", "held_id"),
            ("heldTimestamp", "held_timestamp"),
            ("held", "held"),
            ("age", "age"),
            ("maskedFaultPresent", "masked_fault_present"),
            ("maskedFaultCode", "masked_fault_code"),
            ("maskedFaultOrigin", "masked_fault_origin"),
        ];
        for (role, suffix) in roles {
            descriptor["states"][role] = serde_json::json!(format!("__gf_hold_last_{suffix}_held"));
        }
        let manifest = serde_json::json!({
            "format":"GhostFlow/control-v1", "name":"Hold", "bytecodeSha256":"digest",
            "inputs":[], "outputs":[], "schedules":[], "timers":[], "configs":[],
            "signals":[descriptor], "sensors":[{
                "name":"probe", "type":"Number", "valueInput":"__gf_sensor_value_probe",
                "sampleMs":null, "staleMs":null, "recoverSamples":null,
                "window":null, "filter":null, "validMin":null, "validMax":null,
                "okInput":"__gf_sensor_ok_probe", "faultInput":"__gf_sensor_fault_probe",
                "samplePresentInput":"__gf_sensor_sample_present_probe",
                "sampleEpochInput":"__gf_sensor_sample_epoch_probe",
                "sampleIdInput":"__gf_sensor_sample_id_probe",
                "sampleTimestampInput":"__gf_sensor_sample_timestamp_probe"
            }]
        });
        let caps = [Capability {
            kind: "sensor".into(),
            name: "probe".into(),
            value_type: "number".into(),
        }];
        verify_manifest(&manifest, "GhostFlow/control-v1", "digest", &caps).unwrap();
        for payload in [
            "Bool",
            "Int",
            "Percent",
            "Duration",
            "Date",
            "TimeOfDay",
            "DateTime",
            "Temperature",
        ] {
            let mut valid = manifest.clone();
            valid["signals"][0]["payloadType"] = serde_json::json!(payload);
            verify_manifest(&valid, "GhostFlow/control-v1", "digest", &caps).unwrap();
        }
        for (field, bad) in [
            ("quality", serde_json::json!("estimated")),
            ("errorType", Value::Null),
            ("errorType", serde_json::json!("ClockFault")),
            ("sourceMode", serde_json::json!("scan")),
            ("sources", serde_json::json!([])),
            ("forAtMostMs", serde_json::json!(0)),
            ("forAtMostMs", serde_json::json!(-1)),
            ("forAtMostMs", serde_json::json!(0.5)),
            ("forAtMostMs", serde_json::json!(9007199254740992_u64)),
            ("payloadType", serde_json::json!("Result")),
            ("members", serde_json::json!(["A"])),
            ("initial", serde_json::json!(0)),
        ] {
            let mut invalid = manifest.clone();
            invalid["signals"][0][field] = bad;
            assert_eq!(
                verify_manifest(&invalid, "GhostFlow/control-v1", "digest", &caps)
                    .unwrap_err()
                    .code,
                ErrorCode::ManifestMismatch,
                "{field}"
            );
        }
        for (role, _) in roles {
            let mut invalid = manifest.clone();
            invalid["signals"][0]["states"]
                .as_object_mut()
                .unwrap()
                .remove(role);
            assert_eq!(
                verify_manifest(&invalid, "GhostFlow/control-v1", "digest", &caps)
                    .unwrap_err()
                    .code,
                ErrorCode::ManifestMismatch,
                "missing {role}"
            );
        }
        for payload in [
            "Mode",
            "SensorFault",
            "ClockFault",
            "CalendarFault",
            "TemporalContextFault",
        ] {
            let mut enumeration = manifest.clone();
            enumeration["signals"][0]["payloadType"] = serde_json::json!(payload);
            let members = fault_members(payload).unwrap_or(&["Off", "On"]);
            enumeration["signals"][0]["members"] = serde_json::json!(members);
            verify_manifest(&enumeration, "GhostFlow/control-v1", "digest", &caps).unwrap();
            enumeration["signals"][0]["members"] = serde_json::json!(["Off", "Off"]);
            assert_eq!(
                verify_manifest(&enumeration, "GhostFlow/control-v1", "digest", &caps)
                    .unwrap_err()
                    .code,
                ErrorCode::ManifestMismatch,
                "{payload} members"
            );
        }
        let mut maximal_duration = manifest.clone();
        maximal_duration["signals"][0]["forAtMostMs"] = serde_json::json!(9007199254740991_u64);
        verify_manifest(&maximal_duration, "GhostFlow/control-v1", "digest", &caps).unwrap();
        let mut bounded = manifest.clone();
        bounded["signals"] = Value::Array(
            (0..9)
                .map(|index| {
                    let mut signal = descriptor.clone();
                    let name = format!("held{index}");
                    signal["name"] = serde_json::json!(name);
                    for (role, suffix) in roles {
                        signal["states"][role] =
                            serde_json::json!(format!("__gf_hold_last_{suffix}_{name}"));
                    }
                    for (role, suffix) in [("lastEpoch", "source_epoch"), ("lastId", "source_id")] {
                        signal["sources"][0]["states"][role] =
                            serde_json::json!(format!("__gf_hold_last_{suffix}_{name}_7"));
                    }
                    signal
                })
                .collect(),
        );
        verify_manifest(&bounded, "GhostFlow/control-v1", "digest", &caps).unwrap();
        bounded["signals"].as_array_mut().unwrap().push(descriptor);
        let error = verify_manifest(&bounded, "GhostFlow/control-v1", "digest", &caps).unwrap_err();
        assert_eq!(error.code, ErrorCode::ManifestMismatch);
        assert_eq!(
            error.message,
            "temporal signal generated resources exceed the 128 field profile"
        );
    }

    #[test]
    fn debounce_manifest_domains_and_private_roles_are_strict() {
        let descriptor = serde_json::json!({
            "kind": "debounce", "name": "stable", "payloadType": "Bool",
            "errorType": null, "sourceMode": "scan", "stableForMs": 2000,
            "initial": false, "clockInput": "__gf_now_ms", "sources": [],
            "states": {
                "stable": "__gf_debounce_stable_stable",
                "candidate": "__gf_debounce_candidate_stable",
                "candidateActive": "__gf_debounce_candidate_active_stable",
                "candidateSince": "__gf_debounce_candidate_since_stable",
                "lastSourceTag": "__gf_debounce_last_source_tag_stable"
            }
        });
        let manifest = serde_json::json!({
            "format": "GhostFlow/control-v1", "name": "Debounce", "bytecodeSha256": "digest",
            "inputs": [], "outputs": [], "sensors": [], "schedules": [], "timers": [],
            "configs": [], "signals": [descriptor]
        });
        verify_manifest(&manifest, "GhostFlow/control-v1", "digest", &[]).unwrap();
        let mut enumeration = manifest.clone();
        enumeration["signals"][0]["payloadType"] = serde_json::json!("Mode");
        enumeration["signals"][0]["members"] = serde_json::json!(["Off", "On"]);
        enumeration["signals"][0]["initial"] = serde_json::json!(0);
        verify_manifest(&enumeration, "GhostFlow/control-v1", "digest", &[]).unwrap();
        for name in [
            "SensorFault",
            "ClockFault",
            "CalendarFault",
            "TemporalContextFault",
        ] {
            let mut builtin = enumeration.clone();
            builtin["signals"][0]["payloadType"] = serde_json::json!(name);
            builtin["signals"][0]["members"] = serde_json::json!(fault_members(name).unwrap());
            verify_manifest(&builtin, "GhostFlow/control-v1", "digest", &[]).unwrap();
            builtin["signals"][0]["members"]
                .as_array_mut()
                .unwrap()
                .reverse();
            assert_eq!(
                verify_manifest(&builtin, "GhostFlow/control-v1", "digest", &[])
                    .unwrap_err()
                    .code,
                ErrorCode::ManifestMismatch,
                "{name} fixed enum order"
            );
        }
        for (field, bad) in [
            ("stableForMs", serde_json::json!(0)),
            ("stableForMs", serde_json::json!(-1)),
            ("stableForMs", serde_json::json!(0.5)),
            ("stableForMs", serde_json::json!(9007199254740992_u64)),
            ("initial", serde_json::json!(0)),
            ("payloadType", serde_json::json!("Number")),
            ("errorType", serde_json::json!("UserFault")),
            ("sourceMode", serde_json::json!("physical")),
            ("clockInput", serde_json::json!("clock")),
            ("members", serde_json::json!(["Off", "On"])),
            ("kind", serde_json::json!("unknown")),
        ] {
            let mut invalid = manifest.clone();
            invalid["signals"][0][field] = bad;
            assert_eq!(
                verify_manifest(&invalid, "GhostFlow/control-v1", "digest", &[])
                    .unwrap_err()
                    .code,
                ErrorCode::ManifestMismatch,
                "field {field}"
            );
        }
        for bad in [
            serde_json::json!([]),
            serde_json::json!(["Off", "Off"]),
            serde_json::json!(["Bad Member"]),
        ] {
            let mut invalid = enumeration.clone();
            invalid["signals"][0]["members"] = bad;
            assert_eq!(
                verify_manifest(&invalid, "GhostFlow/control-v1", "digest", &[])
                    .unwrap_err()
                    .code,
                ErrorCode::ManifestMismatch
            );
        }
        for bad in [-1.0, 0.5, 2.0] {
            let mut invalid = enumeration.clone();
            invalid["signals"][0]["initial"] = serde_json::json!(bad);
            assert_eq!(
                verify_manifest(&invalid, "GhostFlow/control-v1", "digest", &[])
                    .unwrap_err()
                    .code,
                ErrorCode::ManifestMismatch
            );
        }
        for role in [
            "stable",
            "candidate",
            "candidateActive",
            "candidateSince",
            "lastSourceTag",
        ] {
            let mut invalid = manifest.clone();
            invalid["signals"][0]["states"]
                .as_object_mut()
                .unwrap()
                .remove(role);
            assert_eq!(
                verify_manifest(&invalid, "GhostFlow/control-v1", "digest", &[])
                    .unwrap_err()
                    .code,
                ErrorCode::ManifestMismatch,
                "missing {role}"
            );
            invalid = manifest.clone();
            invalid["signals"][0]["states"][role] = serde_json::json!("__gf_debounce_stable_other");
            assert_eq!(
                verify_manifest(&invalid, "GhostFlow/control-v1", "digest", &[])
                    .unwrap_err()
                    .code,
                ErrorCode::ManifestMismatch,
                "wrong {role}"
            );
        }
        let mut oversized = manifest.clone();
        oversized["signals"] = Value::Array(
            (0..26)
                .map(|index| {
                    let mut signal = descriptor.clone();
                    let name = format!("stable{index}");
                    signal["name"] = serde_json::json!(name);
                    for (role, suffix) in DEBOUNCE_ROLES {
                        signal["states"][role] =
                            serde_json::json!(format!("__gf_debounce_{suffix}_{name}"));
                    }
                    signal
                })
                .collect(),
        );
        assert_eq!(
            verify_manifest(&oversized, "GhostFlow/control-v1", "digest", &[])
                .unwrap_err()
                .code,
            ErrorCode::ManifestMismatch,
            "26 raw debounce nodes exceed 128 private states"
        );
    }

    #[test]
    fn signed_hold_last_domains_and_bytecode_bindings_are_checked_before_target_loader() {
        let capabilities: Vec<_> = [
            ("sensor", "start", "bool"),
            ("sensor", "probe", "number"),
            ("sensor", "backup", "number"),
            ("actuator", "measuredResult", "bool"),
            ("actuator", "finiteResult", "bool"),
            ("actuator", "booleanResult", "bool"),
            ("actuator", "integerResult", "bool"),
        ]
        .into_iter()
        .map(|(kind, name, value_type)| Capability {
            kind: kind.into(),
            name: name.into(),
            value_type: value_type.into(),
        })
        .collect();
        let accept =
            |bytes: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
                ghostflow_core::Module::load(bytes)
                    .map(|_| true)
                    .map_err(|error| error.to_string())
            };
        let mut current = profile(&accept);
        current.available_capabilities = &capabilities;
        let formats = strings(&["GhostFlow/control-v1", "GhostFlow/control-v4"]);
        current.supported_manifest_formats = &formats;
        verify_portable_package(&fixture_for("hold-basic-valid"), &current).unwrap();
        let error =
            match verify_portable_package(&fixture_for("hold-basic-bytecode-default"), &current) {
                Err(error) => error,
                Ok(_) => panic!("forged hold state default was accepted"),
            };
        assert_eq!(error.code, ErrorCode::ManifestMismatch);
        verify_portable_package(&fixture_for("hold-valid"), &current).unwrap();
        let called = std::cell::Cell::new(false);
        let reject = |_: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
            called.set(true);
            Ok(true)
        };
        current.target_loader = &reject;
        let mut scenarios: Vec<String> = [
            "hold-duration-missing",
            "hold-duration-zero",
            "hold-duration-fraction",
            "hold-duration-overflow",
            "hold-quality",
            "hold-error-type",
            "hold-extra-field",
            "hold-role-missing",
            "hold-role-wrong",
            "hold-payload-type",
            "hold-enum-missing",
            "hold-enum-duplicate",
            "hold-enum-built-in",
            "hold-source-empty",
            "hold-source-mode",
            "hold-source-unknown",
            "hold-source-tag-zero",
            "hold-source-reordered",
            "hold-source-id-missing",
            "hold-source-state-extra",
            "hold-source-history-alias",
            "hold-sample-missing",
            "hold-sample-wrong",
            "hold-descriptors-deleted",
            "hold-bytecode-int-default",
            "hold-bytecode-bool-default",
            "hold-bytecode-source-id-default",
            "hold-bytecode-source-epoch-default",
            "hold-bytecode-state-name",
            "hold-bytecode-source-state-name",
            "hold-bytecode-sample-name",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();
        scenarios.extend(HOLD_LAST_ROLES.map(|(role, _)| format!("hold-bytecode-default-{role}")));
        for scenario in scenarios {
            let error = verify_portable_package(&fixture_for(&scenario), &current).unwrap_err();
            let expected = if scenario == "hold-duration-overflow" {
                ErrorCode::InvalidCanonicalJson
            } else {
                ErrorCode::ManifestMismatch
            };
            assert_eq!(error.code, expected, "{scenario}: {error:?}");
            assert!(!called.get(), "{scenario} reached target loader");
        }
    }

    #[test]
    fn signed_debounce_domains_and_bytecode_bindings_are_checked_before_target_loader() {
        let capabilities = vec![
            Capability {
                kind: "sensor".into(),
                name: "start".into(),
                value_type: "bool".into(),
            },
            Capability {
                kind: "sensor".into(),
                name: "probe".into(),
                value_type: "bool".into(),
            },
            Capability {
                kind: "sensor".into(),
                name: "backup".into(),
                value_type: "bool".into(),
            },
            Capability {
                kind: "actuator".into(),
                name: "rawResult".into(),
                value_type: "bool".into(),
            },
            Capability {
                kind: "actuator".into(),
                name: "finiteResult".into(),
                value_type: "bool".into(),
            },
            Capability {
                kind: "actuator".into(),
                name: "measuredResult".into(),
                value_type: "bool".into(),
            },
        ];
        let accept =
            |bytes: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
                ghostflow_core::Module::load(bytes)
                    .map(|_| true)
                    .map_err(|error| error.to_string())
            };
        let mut current = profile(&accept);
        current.available_capabilities = &capabilities;
        verify_portable_package(&fixture_for("debounce-valid"), &current).unwrap();
        let called = std::cell::Cell::new(false);
        let reject = |_: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
            called.set(true);
            Ok(true)
        };
        current.target_loader = &reject;
        for scenario in [
            "debounce-duration-missing",
            "debounce-duration-zero",
            "debounce-duration-fraction",
            "debounce-extra-field",
            "debounce-role-missing",
            "debounce-role-wrong",
            "debounce-enum-missing",
            "debounce-enum-duplicate",
            "debounce-enum-initial",
            "debounce-error-type",
            "debounce-source-unknown",
            "debounce-source-tag-zero",
            "debounce-source-duplicate",
            "debounce-source-states-missing",
            "debounce-source-id-missing",
            "debounce-source-epoch-name",
            "debounce-source-state-extra",
            "debounce-source-history-alias",
            "debounce-sample-missing",
            "debounce-sample-wrong",
            "debounce-descriptors-deleted",
            "debounce-bytecode-default",
            "debounce-bytecode-state-name",
            "debounce-bytecode-sample-name",
            "debounce-bytecode-source-id-default",
            "debounce-bytecode-source-epoch-default",
            "debounce-bytecode-source-state-name",
        ] {
            let error = verify_portable_package(&fixture_for(scenario), &current).unwrap_err();
            assert_eq!(
                error.code,
                ErrorCode::ManifestMismatch,
                "{scenario}: {error:?}"
            );
            assert!(!called.get(), "{scenario} reached the target loader");
        }
    }

    #[test]
    fn signed_result_sensor_metadata_is_validated_before_loader() {
        let capabilities = vec![
            Capability {
                kind: "sensor".into(),
                name: "probe".into(),
                value_type: "number".into(),
            },
            Capability {
                kind: "actuator".into(),
                name: "dry".into(),
                value_type: "bool".into(),
            },
            Capability {
                kind: "actuator".into(),
                name: "held".into(),
                value_type: "bool".into(),
            },
        ];
        let accept =
            |_: &[u8], context: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
                assert_eq!(
                    context.manifest["sensors"][0]["faultInput"],
                    "__gf_sensor_fault_probe"
                );
                assert_eq!(
                    context.manifest["signals"][0]["faultInput"],
                    "__gf_signal_fault_stable"
                );
                Ok(true)
            };
        let mut current = profile(&accept);
        current.available_capabilities = &capabilities;
        verify_portable_package(&fixture_for("result-valid"), &current).unwrap();
        let reject = |_: &[u8], _: &TargetLoaderContext<'_>| -> std::result::Result<bool, String> {
            panic!("invalid fault source must reject before loader")
        };
        current.target_loader = &reject;
        for scenario in [
            "result-sensor-missing",
            "result-signal-missing",
            "result-sensor-wrong",
            "result-signal-wrong",
            "result-sensor-collision",
            "result-signal-collision",
        ] {
            let error = verify_portable_package(&fixture_for(scenario), &current).unwrap_err();
            assert_eq!(
                error.code,
                ErrorCode::ManifestMismatch,
                "{scenario}: {error:?}"
            );
        }
    }

    #[test]
    fn target_loader_panic_is_reported_as_rejection() {
        let bytes = fixture();
        let panic_loader =
            |_bytes: &[u8],
             _context: &TargetLoaderContext<'_>|
             -> std::result::Result<bool, String> { panic!("invalid bytecode") };
        assert_eq!(
            verify_portable_package(&bytes, &profile(&panic_loader))
                .unwrap_err()
                .code,
            ErrorCode::BytecodeRejected
        );
    }

    #[test]
    fn verifier_profile_rejects_invalid_unused_entries() {
        let bytes = fixture();
        let loader = |_bytes: &[u8],
                      _context: &TargetLoaderContext<'_>|
         -> std::result::Result<bool, String> { Ok(true) };
        let mut invalid = profile(&loader);
        invalid.supported_runtime_abis = Box::leak(Box::new(strings(&[
            "GhostFlow/framed-scan-abi-v1",
            "not valid!",
        ])));
        assert_eq!(
            verify_portable_package(&bytes, &invalid).unwrap_err().code,
            ErrorCode::InvalidIdentity
        );
    }

    #[test]
    fn encoded_artifact_limit_is_checked_before_decode() {
        assert_eq!(
            decode_base64("AAAA", "artifact", 1).unwrap_err().code,
            ErrorCode::ArtifactTooLarge
        );
    }

    #[test]
    fn source_filename_limit_matches_ecmascript_utf16_units() {
        let filename = format!("{}{}.ghost.md", "가".repeat(246), "a");
        assert_eq!(filename.encode_utf16().count(), 256);
        assert!(require_source_filename(&filename, "filename").is_ok());
    }

    #[test]
    fn empty_transport_is_rejected_without_panicking() {
        let loader =
            |_bytes: &[u8],
             _context: &TargetLoaderContext<'_>|
             -> std::result::Result<bool, String> { panic!("loader must not run") };
        assert_eq!(
            verify_portable_package(&[], &profile(&loader))
                .unwrap_err()
                .code,
            ErrorCode::InvalidTransport
        );
    }

    #[test]
    fn canonical_numbers_follow_ecmascript_spelling() {
        let value: Value =
            serde_json::from_str(r#"{"fixed":0.000001,"negativeZero":-0.0,"scientific":1e-7}"#)
                .unwrap();
        assert_eq!(
            canonical_json(&value, VerifierLimits::default()).unwrap(),
            br#"{"fixed":0.000001,"negativeZero":0,"scientific":1e-7}"#
        );
    }
}
