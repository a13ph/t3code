"""Run the cited-passage tests, then undo each fix in turn and expect the tests to fail.

Prints one line per case and NEGATIVE CHECK PASS or FAIL.
"""

import pathlib
import re
import subprocess
import sys

APP = pathlib.Path("apps/mobile")
ITEMS = "apps/mobile/src/lib/quickAnswerItems.ts"
VIEWS = "apps/mobile/src/lib/assistantCitationSelection.ts"
FOLLOW = "apps/mobile/src/features/read-aloud/readAloudFollow.ts"
TESTS = [
    "apps/mobile/src/lib/quickAnswerItems.test.ts",
    "apps/mobile/src/features/read-aloud/readAloudFollow.test.ts",
]
CASES = [
    (
        "plain passages not painted",
        ITEMS,
        "...plain.map((range) => ({ ...range, color: colors.plain, borderRadius: 4 })),",
        "",
        "paints every cited passage",
    ),
    (
        "overlaps painted twice",
        ITEMS,
        "if (last && start < last.end)",
        "if (last && start < -1)",
        "paints overlapping plain passages once",
    ),
    (
        "table tinted per passage",
        ITEMS,
        'if (block.kind !== "text")',
        'if (block.kind === "none")',
        "tints a cited table once",
    ),
    (
        "passage shown in every view",
        VIEWS,
        "return !match || (match.start < end && match.end > start);",
        "return true;",
        "leaves a passage to the part",
    ),
    (
        "cited passage followed",
        FOLLOW,
        "last.index >= others",
        "last.index >= 0",
        "follows what is read",
    ),
]


def run() -> tuple[int, str]:
    done = subprocess.run(
        ["vp", "test", "run", *(str(pathlib.PurePath(test).relative_to(APP)) for test in TESTS)],
        cwd=APP,
        capture_output=True,
        text=True,
        timeout=300,
    )
    text = re.sub(r"\x1b\[[0-9;]*m", "", done.stdout + done.stderr)
    return done.returncode, text


ok = True
code, output = run()
counts = re.findall(r"^\s*(Test Files|Tests)\s+(.*)$", output, re.M)
print("UNCHANGED", "PASS" if code == 0 else "FAIL", counts, flush=True)
if code != 0:
    print(output)
    ok = False
for name, file, old, new, test in CASES:
    path = pathlib.Path(file)
    source = path.read_text(encoding="utf-8")
    if source.count(old) != 1:
        print("STALE CASE", name, source.count(old))
        ok = False
        continue
    path.write_text(source.replace(old, new), encoding="utf-8")
    code, output = run()
    path.write_text(source, encoding="utf-8")
    failed = sorted(set(re.findall(r"FAIL\s+(.*)$", output, re.M)))
    caught = code != 0 and any(test in line for line in failed)
    print("CAUGHT" if caught else "MISSED", name, failed, flush=True)
    if not caught:
        print(output)
        ok = False
print("NEGATIVE CHECK", "PASS" if ok else "FAIL")
sys.exit(0 if ok else 1)
