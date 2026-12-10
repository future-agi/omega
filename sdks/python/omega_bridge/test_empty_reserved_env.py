"""An empty reserved host name means the same as an unset one for every name the Python bridge reads."""
from __future__ import annotations

import os
import unittest
from unittest import mock

from omega_bridge import _pg_reads, persistence, provision_cli


class EmptyEqualsUnset(unittest.TestCase):
    def test_empty_postgres_uri_path_selects_the_sqlite_backend(self):
        for name in persistence.FILE_NAMES:
            self.assertIsNone(persistence.resolve_postgres_target({name: ""}))
            self.assertEqual(persistence.resolve_postgres_target({name: ""}), persistence.resolve_postgres_target({}))

    def test_empty_uri_names_select_the_sqlite_backend(self):
        for name in persistence.URI_NAMES:
            self.assertIsNone(persistence.resolve_postgres_target({name: ""}))

    def test_empty_file_name_does_not_shadow_a_set_uri(self):
        uri = "postgresql://user@127.0.0.1:5432/db"
        env = {persistence.FILE_NAMES[0]: "", persistence.URI_NAMES[0]: uri}
        self.assertEqual(persistence.resolve_postgres_target(env).host, persistence.resolve_postgres_target({persistence.URI_NAMES[0]: uri}).host)

    def test_empty_admin_and_key_paths_are_refused_as_when_unset(self):
        def outcome(env):
            with mock.patch.dict(os.environ, env, clear=True):
                try:
                    provision_cli._inputs()
                except provision_cli.ConfigRefused:
                    return "refused"
                return "accepted"
        absent = outcome({})
        self.assertEqual(absent, "refused")
        self.assertEqual(outcome({provision_cli.ADMIN_ENV: "", provision_cli.KEY_ENV: ""}), absent)
        self.assertEqual(outcome({provision_cli.ADMIN_ENV: ""}), absent)

    def test_empty_test_postgres_switch_is_off(self):
        with mock.patch.dict(os.environ, {"OMEGA_BRIDGE_TEST_POSTGRES": ""}):
            self.assertFalse(_pg_reads.is_pg())


if __name__ == "__main__":
    unittest.main()
