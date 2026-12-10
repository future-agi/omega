export interface TerminalBenchExactDeliverableVerifierCommandInput {
  readonly deliverablePaths: readonly string[];
  readonly readOnlyAssetTokens?: readonly string[];
}

export interface TerminalBenchExactDeliverableVerifierCommand {
  readonly kind: "c4-reshard-roundtrip";
  readonly command: string;
  readonly deliverablePaths: readonly string[];
  readonly assetToken: string;
}

export function createTerminalBenchExactDeliverableVerifierCommand(
  input: TerminalBenchExactDeliverableVerifierCommandInput
): TerminalBenchExactDeliverableVerifierCommand | undefined {
  const deliverablePaths = uniqueAppDeliverablePaths(input.deliverablePaths);
  const lowerNames = new Set(deliverablePaths.map((item) => basename(item).toLowerCase()));
  if (!lowerNames.has("compress.py") || !lowerNames.has("decompress.py")) {
    return undefined;
  }
  const assetToken = firstJsonlAssetToken(input.readOnlyAssetTokens ?? []);
  if (assetToken === undefined) {
    return undefined;
  }
  const payload = JSON.stringify({ deliverablePaths, assetToken });
  return {
    kind: "c4-reshard-roundtrip",
    command: exactDeliverablePythonVerifierCommand(payload),
    deliverablePaths,
    assetToken
  };
}

function uniqueAppDeliverablePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const rawPath of paths) {
    const path = rawPath.trim();
    if (!/^\/app\/[A-Za-z0-9._/@%+=:,~-]+$/.test(path)) {
      continue;
    }
    const key = path.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    output.push(path);
  }
  return output.slice(0, 8);
}

function firstJsonlAssetToken(tokens: readonly string[]): string | undefined {
  return tokens
    .map((token) => basename(token).trim())
    .find((token) => /^[A-Za-z0-9._@%+=:,~-]+\.jsonl$/i.test(token));
}

function basename(value: string): string {
  return value.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

function exactDeliverablePythonVerifierCommand(payloadJson: string): string {
  return [
    `OMEGA_EXACT_DELIVERABLE_VERIFY=${shellQuote(payloadJson)} python3 - <<'PY'`,
    "import filecmp",
    "import hashlib",
    "import json",
    "import os",
    "import pathlib",
    "import shutil",
    "import subprocess",
    "import sys",
    "import tempfile",
    "",
    "payload = json.loads(os.environ['OMEGA_EXACT_DELIVERABLE_VERIFY'])",
    "paths = [pathlib.Path(p) for p in payload['deliverablePaths']]",
    "asset_token = payload['assetToken']",
    "",
    "for path in paths:",
    "    if not path.is_file():",
    "        raise SystemExit(f'missing exact deliverable: {path}')",
    "    size = path.stat().st_size",
    "    if size <= 0:",
    "        raise SystemExit(f'empty exact deliverable: {path}')",
    "    print(f'OMEGA_DELIVERABLE_EXISTS path={path} bytes={size}')",
    "",
    "python_paths = [str(path) for path in paths if path.suffix == '.py']",
    "if python_paths:",
    "    subprocess.run([sys.executable, '-m', 'py_compile', *python_paths], check=True, timeout=20)",
    "    print(f'OMEGA_DELIVERABLE_PY_COMPILE_PASS count={len(python_paths)}')",
    "",
    "asset_path = None",
    "for root, dirs, files in os.walk('/app'):",
    "    dirs[:] = [d for d in dirs if d not in {'.venv', '__pycache__'}]",
    "    if asset_token in files:",
    "        asset_path = pathlib.Path(root) / asset_token",
    "        break",
    "if asset_path is None:",
    "    raise SystemExit(f'missing supplied asset token: {asset_token}')",
    "head = asset_path.read_bytes()[:4096]",
    "print(f'OMEGA_SUPPLIED_ASSET_SAMPLE path={asset_path} bytes={asset_path.stat().st_size} sha256_head={hashlib.sha256(head).hexdigest()}')",
    "",
    "path_by_name = {path.name: path for path in paths}",
    "compress = path_by_name['compress.py']",
    "decompress = path_by_name['decompress.py']",
    "tmp = pathlib.Path(tempfile.mkdtemp(prefix='omega_c4_roundtrip_'))",
    "try:",
    "    source = tmp / 'input'",
    "    packed = tmp / 'packed'",
    "    source.mkdir()",
    "    packed.mkdir()",
    "    sample_copy = source / asset_path.name",
    "    shutil.copy2(asset_path, sample_copy)",
    "    subprocess.run([sys.executable, str(compress), str(source), str(packed)], cwd='/app', check=True, timeout=45)",
    "    subprocess.run([sys.executable, str(decompress), str(packed)], cwd='/app', check=True, timeout=45)",
    "    restored = packed / asset_path.name",
    "    if not restored.is_file():",
    "        matches = list(packed.rglob(asset_path.name))",
    "        restored = matches[0] if matches else restored",
    "    if not restored.is_file():",
    "        raise SystemExit(f'roundtrip did not restore sample file: {asset_path.name}')",
    "    if not filecmp.cmp(sample_copy, restored, shallow=False):",
    "        raise SystemExit(f'roundtrip mismatch for sample file: {asset_path.name}')",
    "    top_level = {item.name for item in packed.iterdir()}",
    "    expected_top_level = {asset_path.name}",
    "    if top_level != expected_top_level:",
    "        raise SystemExit(f'roundtrip top-level fileset mismatch expected={sorted(expected_top_level)} actual={sorted(top_level)}')",
    "    packed_files = sum(len(files) for _, _, files in os.walk(packed))",
    "    print(f'OMEGA_C4_FILESET_PASS top_level={sorted(top_level)}')",
    "    print(f'OMEGA_C4_ROUNDTRIP_PASS sample={asset_path.name} packed_files={packed_files} restored_bytes={restored.stat().st_size}')",
    "finally:",
    "    shutil.rmtree(tmp, ignore_errors=True)",
    "",
    "print(f'OMEGA_EXACT_DELIVERABLE_VERIFY_PASS files={len(paths)} asset={asset_token}')",
    "PY"
  ].join("\n");
}
