#!/usr/bin/env python3
"""Check committed export maps without building or importing any package.

python3 -I -B scripts/version-policy/check-published-export-stability.py \
  --repo REPOSITORY --ref FULL_COMMIT \
  --release-repo COORDINATES_REPOSITORY --release-ref FULL_COMMIT

The release projection supplies the 25-package ship list and the ALREADY
classified libraries not yet composed into the candidate's distribution file.
A candidate-owned package never falls back to the projection for a missing tier.
The output identifies both policy authorities: this is not a claim that the
uncomposed candidate already contains the entire coordinates projection.
No project code is loaded, no working-tree files are inspected, and no Git
objects are fetched. Exit 0 means complete static policy coverage, not runtime
qualification, API-report generation, publication, or release acceptance.
"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys

POLICY = 'release/export-stability.json'
DISTRIBUTION = 'release/distribution.json'
TIERS = {'experimental', 'evolving', 'stable'}


def need(condition, message):
    if not condition:
        raise ValueError(message)


class Tree:
    def __init__(self, repo, ref):
        need(re.fullmatch(r'[0-9a-f]{40}', ref), 'ref must be a full commit OID')
        self.repo, self.ref = repo, ref
        self.env = dict(os.environ, GIT_NO_LAZY_FETCH='1',
                        GIT_OPTIONAL_LOCKS='0', GIT_TERMINAL_PROMPT='0')
        need(self.git('rev-parse', ref + '^{commit}').decode().strip() == ref,
             'ref is not a commit')

    def git(self, *args):
        result = subprocess.run(['git', '--no-lazy-fetch', '-C', self.repo, *args],
                                env=self.env, capture_output=True)
        need(result.returncode == 0, 'Git read failed: ' + ' '.join(args))
        return result.stdout

    def read(self, path):
        return self.git('show', self.ref + ':' + path)

    def json(self, path):
        return json.loads(self.read(path))

    def binding(self, path):
        raw = self.read(path)
        return {'repository': self.repo, 'ref': self.ref, 'path': path,
                'sha256': hashlib.sha256(raw).hexdigest()}


def members(distribution):
    ship = distribution['ship']
    names = [ship['cli'], *ship['libraries']]
    need(len(names) == len(set(names)), 'duplicate published package')
    need(all(re.fullmatch(r'@omega/[a-z0-9-]+', name) for name in names),
         'invalid workspace package name')
    return names


def exported_entries(manifest):
    exports = manifest.get('exports')
    if exports is None:
        return set()
    if isinstance(exports, (str, list)):
        return {'.'}
    need(isinstance(exports, dict), 'invalid exports shape')
    if not exports:
        return set()
    keys = list(exports)
    if not any(key.startswith('.') for key in keys):
        return {'.'}  # root conditional exports, not subpath keys
    need(all(key == '.' or key.startswith('./') for key in keys),
         'mixed exports conditions and subpaths')
    need(not any('*' in key for key in keys),
         'wildcard exports require an explicit policy expansion')
    return {key for key, target in exports.items() if target is not None}


def check(candidate, projection, expected_packages):
    source_distribution = candidate.json(DISTRIBUTION)
    projected_distribution = projection.json(DISTRIBUTION)
    source_names, names = members(source_distribution), members(projected_distribution)
    need(len(names) == expected_packages, 'published package count differs')
    need(set(source_names) <= set(names), 'candidate publishes a package outside the projection')
    need(source_distribution['ship']['cli'] == projected_distribution['ship']['cli'],
         'candidate and projection disagree on CLI identity')
    source_policy, projected_policy = candidate.json(POLICY), projection.json(POLICY)
    for policy in (source_policy, projected_policy):
        need(policy.get('schemaVersion') == 1, 'unsupported policy schema')
        need(isinstance(policy.get('packages'), dict), 'missing policy packages')
        need(set(policy.get('tiers', {})) == TIERS, 'unexpected policy tiers')
    need(set(source_policy['packages']) <= set(names), 'unshipped source policy package')
    need(set(projected_policy['packages']) <= set(names), 'unshipped projected policy package')
    rows, findings = [], []
    for name in names:
        path = 'packages/' + name.split('/')[1] + '/package.json'
        manifest = candidate.json(path)
        need(manifest['name'] == name, 'manifest identity mismatch: ' + path)
        # Source-owned entries must be fixed at source, never covered up by an
        # older projected record. Newly composed packages also use source policy.
        source_owned = name in source_names or name in source_policy['packages']
        authority = source_policy if source_owned else projected_policy
        definition = authority['packages'].get(name, {})
        entries = definition.get('entries', {})
        need(isinstance(entries, dict), 'invalid entries: ' + name)
        actual = exported_entries(manifest)
        for entry in sorted(actual):
            record = entries.get(entry)
            if not isinstance(record, dict) or record.get('tier') not in TIERS:
                findings.append({'check': 'EXPORT_WITHOUT_VALID_TIER', 'package': name,
                                 'export': entry, 'manifest': path,
                                 'policy_authority': 'candidate' if source_owned else 'projection'})
            elif not isinstance(record.get('note'), str) or not record['note'].strip():
                findings.append({'check': 'TIER_WITHOUT_REASON', 'package': name, 'export': entry})
        for entry in sorted(set(entries) - actual):
            findings.append({'check': 'POLICY_WITHOUT_EXPORT', 'package': name, 'export': entry})
        rows.append({'package': name, 'manifest': path, 'exports': sorted(actual),
                     'policy_authority': 'candidate' if source_owned else 'projection',
                     'policy_ref': candidate.ref if source_owned else projection.ref})
    return {'status': 'FAIL_STATIC' if findings else 'PASS_STATIC',
            'candidate': candidate.ref, 'projection': projection.ref,
            'packages_checked': len(rows), 'exports_checked': sum(len(r['exports']) for r in rows),
            'policy_bindings': {'candidate': candidate.binding(POLICY),
                                'projection': projection.binding(POLICY)},
            'distribution_bindings': {'candidate': candidate.binding(DISTRIBUTION),
                                      'projection': projection.binding(DISTRIBUTION)},
            'policy_composition': 'Candidate owns its ship list and any added policy packages; '
                                  'only remaining projection libraries inherit projected policy.',
            'rows': rows, 'findings': findings,
            'scope': 'STATIC_ONLY; no project code, build, install, test runner or network'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', required=True)
    parser.add_argument('--ref', required=True)
    parser.add_argument('--release-repo', required=True)
    parser.add_argument('--release-ref', required=True)
    parser.add_argument('--expected-packages', type=int, default=25)
    args = parser.parse_args()
    try:
        result = check(Tree(args.repo, args.ref), Tree(args.release_repo, args.release_ref),
                       args.expected_packages)
    except (ValueError, KeyError, TypeError, OSError) as error:
        result = {'status': 'FAIL_STATIC_INPUT', 'error': str(error)}
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0 if result['status'] == 'PASS_STATIC' else 1


if __name__ == '__main__':
    sys.exit(main())
