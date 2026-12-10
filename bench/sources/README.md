# Pinned source acquisition

`download.py`, `catalog.json` and `requirements-optional.txt` were copied byte-for-byte from the previously verified Omega acquisition scaffold. The test import path was adapted for discovery from the repository root; `provenance.json` records both original and adapted hashes. No corpus data or credentials are included.

Use `pnpm bench fetch SUITE` / `verify SUITE`, or `python3 bench/sources/download.py plan SUITE` for a no-write source plan. `HF_TOKEN` is read only for authorized Hugging Face downloads; never store it in the catalog or command line. Optional Hugging Face snapshot support is listed in `requirements-optional.txt`; install it in your chosen Python environment when needed. AppWorld remains a documented manual install.

Catalog `source_lock` strings are retained unchanged so existing acquisition receipts keep their identity. `source-lock-locations.json` resolves these logical names to existing canonical protocol locks in the Omega harness; it avoids duplicating locks. Acquisition pins and protocol task hashes are separate checks. In particular the newer Terminal-Bench download revision is not asserted equal to old per-task harness material, and tau2 references the aggregate lock's `sources.tau2` entry.

A successful download/verify establishes only pinned material custody. The existing benchmark builders still own staging, environment setup and scoring. Sources, converted rows, attachments and run outputs belong in ignored `bench/data/`, `bench/runs/`, or an external cache. Local files that differ from a pin are preserved and refused, not overwritten.
