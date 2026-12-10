# Installed adapters

This directory is part of the trusted runtime installation, not a project plugin directory. Adapter modules export `ADAPTER_ID`, `IMPORT_ROOTS`, `find` and `run` as described in the package README. Metadata must load without importing an optional project SDK. Resolve that SDK relative to the discovered module's `__file__` inside `find`.

Names beginning with an underscore, declaration files, tests and documentation are not adapter modules. No framework adapters ship in the initial runtime seam. Synthetic test adapters live only in isolated test installations.
