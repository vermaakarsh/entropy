# Hard `>1k-line` FAIL gate

Rejected. A hard fail fires on lockfiles, snapshots, generated clients, and
fixtures. Hand-written source that grows past 1,000 lines is `WARN`. Generated
files, lockfiles, snapshots, and fixtures are excluded.
