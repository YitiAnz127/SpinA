"""Build a frozen, page-addressable text corpus from PDFs attached to a SpinA snapshot."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def frozen_digest(database):
    wal = Path(str(database) + "-wal")
    if wal.is_file() and wal.stat().st_size:
        raise ValueError("Database has a nonempty WAL; use an independent SQLite snapshot for page binding.")
    return digest(database)


def extract(root, item):
    path = (root / item["path"]).resolve()
    if not path.is_relative_to(root) or not path.is_file() or path.suffix.lower() != ".pdf":
        return "unavailable", []
    pdf = path.read_bytes()
    sha256 = hashlib.sha256(pdf).hexdigest()
    if item["expected_digest"] and sha256 != item["expected_digest"]:
        return "changed", []
    try:
        proc = subprocess.run(["pdftotext", "-enc", "UTF-8", "-raw", "-", "-"],
                              input=pdf, capture_output=True, timeout=90)
    except subprocess.TimeoutExpired:
        return "extract_timeout", []
    if proc.returncode:
        return "extract_failed", []
    pages = proc.stdout.decode("utf-8", "replace").split("\f")
    if not pages[-1].strip():
        pages.pop()
    if item["expected_pages"] != len(pages):
        return "page_count_mismatch", []
    rows = []
    for page, text in enumerate(pages, 1):
        if text.strip():
            rows.append({k: item[k] for k in ("paper_id", "doi", "title", "source_id", "source_kind", "path")} |
                        {"sha256": sha256, "page": page, "text": text.strip()})
    return ("included" if rows else "no_text"), rows


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--database", required=True, type=Path)
    cli.add_argument("--project-root", required=True, type=Path)
    cli.add_argument("--output", required=True, type=Path)
    args = cli.parse_args()
    database, root, output = args.database.resolve(), args.project_root.resolve(), args.output.resolve()
    if output.exists():
        raise SystemExit("Output exists; choose a new snapshot path.")
    database_digest = frozen_digest(database)
    db = sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)
    try:
        attachments, ambiguous = {}, set()
        for table in ("papers", "uncertain_papers"):
            for (record_json,) in db.execute(f"SELECT record_json FROM {table} ORDER BY paper_id"):
                record = json.loads(record_json)
                for src in record["sources"]:
                    paper = record["paper"]
                    key = (paper["paper_id"], src["id"])
                    item = {**paper, "source_id": src["id"], "source_kind": src["kind"], "path": src["path"],
                            "expected_digest": src.get("sha256"), "expected_pages": src["page_count"]}
                    prior = attachments.setdefault(key, item)
                    if any(prior[k] != item[k] for k in ("path", "source_kind", "expected_pages")) or (
                        prior["expected_digest"] and item["expected_digest"] and prior["expected_digest"] != item["expected_digest"]
                    ):
                        ambiguous.add(key)
                    elif not prior["expected_digest"]:
                        prior["expected_digest"] = item["expected_digest"]
    finally:
        db.close()
    output.parent.mkdir(parents=True, exist_ok=True)
    summary = Counter()
    included = set()
    if ambiguous:
        summary["ambiguous_source_id"] = len(ambiguous)
    header = {"format": "spina-knowledge-pages-v1", "database_sha256": database_digest, "extractor": "pdftotext -raw"}
    with tempfile.NamedTemporaryFile("w", dir=output.parent, suffix=".part", encoding="utf-8", newline="\n", delete=False) as file:
        temporary = Path(file.name)
        file.write(json.dumps(header) + "\n")
        try:
            with ThreadPoolExecutor(max_workers=4) as pool:
                eligible = (item for key, item in attachments.items() if key not in ambiguous)
                for status, rows in pool.map(lambda item: extract(root, item), eligible):
                    summary[status] += 1
                    for row in rows:
                        file.write(json.dumps(row, ensure_ascii=False) + "\n")
                        included.add(row["paper_id"])
                    summary["nonempty_pages"] += len(rows)
        except BaseException:
            file.close()
            temporary.unlink(missing_ok=True)
            raise
    try:
        if frozen_digest(database) != database_digest:
            raise ValueError("Database changed while building page snapshot.")
        # Windows rename fails if the destination exists and also works on volumes
        # where the user cannot create hard links.
        if os.name == "nt":
            temporary.rename(output)
        else:
            os.link(temporary, output)
    finally:
        temporary.unlink(missing_ok=True)
    print(json.dumps({**header, "attachment_count": len(attachments), "included_papers": len(included),
                      "source_outcomes": dict(summary), "file_sha256": digest(output)}))


if __name__ == "__main__":
    main()
