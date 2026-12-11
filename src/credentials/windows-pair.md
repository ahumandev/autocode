# Windows credential pairs

`readWindowsCredentialPair(kind, id, pin)` returns `found` with `pair` and a non-enumerable `stamp`, `missing`, or `unavailable`.
`writeGuardedWindowsCredentialPair(kind, id, pair, pin, expectedStamp)` writes a pair; use `"missing"` only for a new entry.
`deleteGuardedWindowsCredentialPair(kind, id, pin, expectedStamp)` deletes an observed pair.
Obtain `pin` with `getWindowsProfilePin()`. A found stamp must remain private: its SHA-256 input includes the password and permits offline guessing.

Pair targets use `AutoCode/v2/{kind}/{id}` and a native comment marker; existing v1 profile APIs and records are unchanged.
Only the username and password are stored in the pair: username is the native Generic Credential `UserName`, and the blob is UTF-16LE password bytes.
Passwords may contain NUL, though other tools may display only the prefix; usernames cannot contain NUL.
Username is limited to 513 UTF-16 code units and password to 2560 bytes.
Credential Manager may display the username and password to the same user; same-token processes and administrators remain trusted.
Managed strings and interprocess frames may retain secrets in memory despite clearing mutable buffers; do not log results, requests, or stamps.

The SID and logon-session pin checks and stamp preflight do not make writes or deletes atomic; concurrent changes can race them.
A transport failure may leave the mutation outcome unknown; reread and reconcile rather than retry blindly.
Pair and v1 records can coexist, and v1 inventory does not enumerate v2 pairs; callers must coordinate migration and configuration updates.
The separate native and configuration updates cannot be committed atomically, and no migration or automatic fallback is performed here.
