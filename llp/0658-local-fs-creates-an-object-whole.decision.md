# LLP 0658: The local-fs store creates an object whole

**Type:** Decision
**Status:** Draft
**Systems:** Sinks, Plugins
**Author:** HypForge
**Date:** 2026-12-30
**Extends:** LLP 0316 (#no-link-no-cache, its remark on the `local-fs` blob store)
**Related:** LLP 0014, LLP 0022, LLP 0452

> An Iceberg export commits with the name of its next `vN.metadata.json`. If
> that name can stand on an empty file, one full disk or one kill blocks the
> table. So the name appears only together with its content.

## Decision {#decision}

<a id="whole-object"></a>**With `ifNoneMatch: '*'` the store writes a second file
in the object's folder, syncs it, and gives it the object's name with a hard
link.** The link fails when the name exists, so of two writers still only one
wins, as in the local cache (LLP 0316 #link-is-the-commit-point). A write that
fails, or a process killed in it, leaves the name free. NFS can report a link as
failed that was made, so after a failure the store looks whether the second file
has two names, and then the write has succeeded.

<a id="no-links"></a>**On a disk without hard links the store removes the second
file and writes under the name itself, and takes the object away again when that
write fails.** The cache refuses such a disk. An export folder may be on one, for
example an exFAT drive, and exports work there today. Only the codes that say so
count: those of LLP 0316, and `EISDIR`, which is what libuv makes of the answer
on Windows. Any other failure, such as a read or write error, is returned
without a direct write. The direct write does not call sync: the name is visible
by then, so a sync that fails would take back a commit that a reader may have
seen.

<a id="staged-name"></a>**The second file's name is a UUID and ends in `.tmp`.** Table
readers take only names that end in `.metadata.json` or its `.gz` forms, and
HypAware Server's archive cleanup knows and removes `.tmp`. It stops at a name it
does not know, so the cache's form (`.tmp.<pid>.<ms>.<rand>`) would block it. The
object's own name is not part of it, so long names still fit. A listing leaves
out a `.tmp` that is gone by the time it is looked at, and no other name: a
missing version must not make an older one look like the newest.

## What stays {#limits}

- A disk that answers a link with another code than these gets no export. The
  error names the code.
- Without hard links a reader can still see the name before its content is
  whole, and a kill in the middle of the write still leaves an unfinished file
  under it. Both as before.
- When the link and the look at the second file both fail, it is not known
  whether the object was stored. The error is returned.
- A kill can leave one small `.tmp` file. Nothing in the client removes it.
- A table that already has an empty metadata file stays blocked until somebody
  deletes that file.
- A write without `ifNoneMatch` replaces the file in place, as before.
