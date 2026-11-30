#!/usr/bin/env python3
"""Export a local, versioned Fabric lineage snapshot for browser-only analysis."""

from __future__ import annotations

import argparse
import base64
import binascii
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any


API_ROOT = "https://api.fabric.microsoft.com/v1"
SCHEMA_VERSION = "1.0"
ITEM_TYPES = {
    "LAKEHOUSE": "Lakehouse",
    "WAREHOUSE": "Warehouse",
    "DATAFLOW": "Dataflow",
    "DATAFLOW_GEN2": "Dataflow",
    "SEMANTICMODEL": "SemanticModel",
    "REPORT": "Report",
    "NOTEBOOK": "Notebook",
    "PIPELINE": "Pipeline",
}


class FabricApi:
    def __init__(self, token: str, api_root: str = API_ROOT) -> None:
        self.token = token
        self.api_root = api_root.rstrip("/")

    def request(
        self,
        method: str,
        url: str,
        body: dict[str, Any] | None = None,
    ) -> tuple[int, dict[str, Any] | None, dict[str, str]]:
        payload = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Accept": "application/json",
        }
        if payload is not None:
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(url, data=payload, headers=headers, method=method)

        for attempt in range(6):
            try:
                with urllib.request.urlopen(request, timeout=60) as response:
                    raw = response.read()
                    parsed = json.loads(raw) if raw else None
                    return response.status, parsed, dict(response.headers.items())
            except urllib.error.HTTPError as error:
                if error.code == 429 or 500 <= error.code < 600:
                    retry_after = int(error.headers.get("Retry-After", "0") or "0")
                    time.sleep(max(retry_after, min(2**attempt, 30)))
                    continue
                message = error.read().decode("utf-8", errors="replace")
                raise RuntimeError(f"{method} {url} returned HTTP {error.code}: {message}") from error
            except (TimeoutError, urllib.error.URLError) as error:
                if attempt == 5:
                    raise RuntimeError(f"{method} {url} failed after retries: {error}") from error
                time.sleep(min(2**attempt, 30))
        raise RuntimeError(f"{method} {url} failed after retries")

    def get_all(self, url: str) -> list[dict[str, Any]]:
        values: list[dict[str, Any]] = []
        next_url: str | None = url
        while next_url:
            status, body, _ = self.request("GET", next_url)
            if status != 200 or not isinstance(body, dict):
                raise RuntimeError(f"Unexpected paginated response from {next_url}")
            page = body.get("value", [])
            if isinstance(page, list):
                values.extend(row for row in page if isinstance(row, dict))
            next_url = body.get("continuationUri")
            token = body.get("continuationToken")
            if not next_url and token:
                separator = "&" if "?" in url else "?"
                next_url = f"{url}{separator}continuationToken={urllib.parse.quote(str(token))}"
        return values

    def get_definition(self, workspace_id: str, item_id: str) -> dict[str, Any]:
        url = (
            f"{self.api_root}/workspaces/{urllib.parse.quote(workspace_id)}"
            f"/items/{urllib.parse.quote(item_id)}/getDefinition"
        )
        status, body, headers = self.request("POST", url, {})
        if status == 202:
            location = headers.get("Location")
            if not location:
                raise RuntimeError("Definition request returned 202 without an operation Location header.")
            for _ in range(90):
                time.sleep(int(headers.get("Retry-After", "2") or "2"))
                op_status, operation, op_headers = self.request("GET", location)
                headers = op_headers
                if op_status == 200 and isinstance(operation, dict):
                    state = str(operation.get("status", "")).lower()
                    if state in ("succeeded", "completed"):
                        result_url = operation.get("resourceLocation")
                        if result_url:
                            _, result, _ = self.request("GET", str(result_url))
                            return result or {}
                        return operation.get("result") or operation
                    if state in ("failed", "cancelled"):
                        raise RuntimeError(str(operation.get("error", "Definition operation failed.")))
            raise RuntimeError("Definition request timed out while polling the Fabric operation.")
        if status != 200 or not isinstance(body, dict):
            raise RuntimeError(f"Definition endpoint returned unexpected status {status}.")
        return body


def get_token() -> str:
    token = os.environ.get("FABRIC_ACCESS_TOKEN")
    if token:
        return token.strip()
    try:
        result = subprocess.run(
            [
                "az",
                "account",
                "get-access-token",
                "--resource",
                "https://api.fabric.microsoft.com",
                "--query",
                "accessToken",
                "-o",
                "tsv",
            ],
            check=True,
            capture_output=True,
            text=True,
        )
    except FileNotFoundError as error:
        raise RuntimeError("Set FABRIC_ACCESS_TOKEN or install Azure CLI and run az login.") from error
    except subprocess.CalledProcessError as error:
        detail = error.stderr.strip() or "Azure CLI could not obtain a Fabric token."
        raise RuntimeError(detail) from error
    if not result.stdout.strip():
        raise RuntimeError("Azure CLI returned an empty Fabric access token.")
    return result.stdout.strip()


def stable_id(*parts: str) -> str:
    return "/".join(urllib.parse.quote(part.strip(), safe="") for part in parts if part.strip())


def item_type(value: str) -> str:
    return ITEM_TYPES.get(value.replace("_", "").upper(), "Other")


def m_partition_dependencies(
    content: str,
    tables_by_name: dict[str, str],
    current_table_id: str,
) -> list[str]:
    source_match = re.search(r"(?im)^\s*source\s*=\s*(?:\r?\n)?", content)
    if not source_match:
        return []
    m_source = content[source_match.end():]
    dependencies = {
        tables_by_name[reference.group(1).replace('""', '"').casefold()]
        for reference in re.finditer(r'#"((?:[^"]|"")+)"', m_source)
        if reference.group(1).replace('""', '"').casefold() in tables_by_name
        and tables_by_name[reference.group(1).replace('""', '"').casefold()] != current_table_id
    }
    return sorted(dependencies)


def normalize_relation(relation: dict[str, Any]) -> dict[str, str] | None:
    source = relation.get("dependentOnItemId")
    target = relation.get("itemId")
    if not source or not target or source == target:
        return None
    kind = str(relation.get("relationType", "dependsOn"))
    return {
        "id": stable_id("relation", str(source), str(target), kind),
        "fromId": str(source),
        "toId": str(target),
        "kind": kind,
    }


def extract_definition_parts(definition: dict[str, Any]) -> list[tuple[str, str]]:
    root = definition.get("definition", definition)
    if not isinstance(root, dict):
        return []
    parts = root.get("parts", [])
    output: list[tuple[str, str]] = []
    if not isinstance(parts, list):
        return output
    for part in parts:
        if not isinstance(part, dict):
            continue
        path = str(part.get("path", ""))
        payload = part.get("payload")
        if not path or not isinstance(payload, str):
            continue
        payload_type = str(part.get("payloadType", "InlineBase64")).lower()
        try:
            content = (
                base64.b64decode(payload).decode("utf-8", errors="replace")
                if payload_type == "inlinebase64"
                else payload
            )
        except (ValueError, binascii.Error):
            print(f"Warning: could not decode definition part {path}.", file=sys.stderr)
            continue
        output.append((path, content))
    return output


def tmdl_entities(
    item: dict[str, Any],
    parts: list[tuple[str, str]],
    snapshot: dict[str, Any],
) -> None:
    tables_by_name: dict[str, str] = {}
    table_content: list[tuple[str, str]] = []
    table_records: dict[str, dict[str, Any]] = {}
    for path, content in parts:
        match = re.search(r"(?m)^\s*table\s+['\"]?([^'\r\n]+?)['\"]?\s*$", content)
        if not match:
            continue
        table_name = match.group(1).strip()
        table_id = stable_id("table", item["id"], table_name)
        tables_by_name[table_name.casefold()] = table_id
        table_content.append((table_name, content))
        table_record: dict[str, Any] = {
            "id": table_id,
            "itemId": item["id"],
            "name": table_name,
        }
        table_records[table_id] = table_record
        snapshot["tables"].append(table_record)

    for table_name, content in table_content:
        table_id = tables_by_name[table_name.casefold()]
        dependencies = m_partition_dependencies(content, tables_by_name, table_id)
        if dependencies:
            table_records[table_id]["dependencyIds"] = dependencies

    unresolved_measures: list[tuple[dict[str, Any], str, str]] = []
    for table_name, content in table_content:
        table_id = tables_by_name[table_name.casefold()]
        for match in re.finditer(r"(?m)^\s*column\s+['\"]?([^'\r\n]+?)['\"]?\s*$", content):
            column_name = match.group(1).strip()
            following = content[match.end():match.end() + 500]
            data_type = re.search(r"(?m)^\s*dataType:\s*([^\r\n]+)", following)
            snapshot["columns"].append({
                "id": stable_id("column", item["id"], table_name, column_name),
                "tableId": table_id,
                "name": column_name,
                **({"dataType": data_type.group(1).strip()} if data_type else {}),
            })

        measure_matches = list(re.finditer(
            r"(?m)^\s*measure\s+['\"]?([^'=\r\n]+?)['\"]?\s*=\s*([^\r\n]*(?:\r?\n(?!(?:\s*(?:measure|column|partition|annotation|formatString|displayFolder)\b))[\t ].*)*)",
            content,
        ))
        for measure_match in measure_matches:
            name = measure_match.group(1).strip()
            expression = measure_match.group(2).strip()
            measure = {
                "id": stable_id("measure", item["id"], table_name, name),
                "itemId": item["id"],
                "tableId": table_id,
                "name": name,
                "expression": expression,
            }
            snapshot["measures"].append(measure)
            unresolved_measures.append((measure, table_name, expression))

    known_objects: dict[str, str] = {}
    for table in snapshot["tables"]:
        if table["itemId"] == item["id"]:
            known_objects[table["name"].casefold()] = table["id"]
    for column in snapshot["columns"]:
        if column["id"].startswith("column/"):
            table = next((entry for entry in snapshot["tables"] if entry["id"] == column["tableId"]), None)
            if table and table["itemId"] == item["id"]:
                known_objects[f"{table['name']}.{column['name']}".casefold()] = column["id"]
    for measure, table_name, _ in unresolved_measures:
        known_objects[f"{table_name}.{measure['name']}".casefold()] = measure["id"]
        known_objects[measure["name"].casefold()] = measure["id"]

    for measure, _, expression in unresolved_measures:
        dependencies: set[str] = set()
        for match in re.finditer(r"(?:'([^']+)'|([\w ]+))\s*\[([^\]]+)\]", expression):
            table_name = (match.group(1) or match.group(2)).strip()
            object_name = match.group(3).strip()
            dependency_id = known_objects.get(f"{table_name}.{object_name}".casefold())
            if dependency_id:
                dependencies.add(dependency_id)
        for object_name in re.findall(r"\[([^\]]+)\]", expression):
            dependency_id = known_objects.get(object_name.strip().casefold())
            if dependency_id and dependency_id != measure["id"]:
                dependencies.add(dependency_id)
        if dependencies:
            measure["dependencyIds"] = sorted(dependencies)


def parse_report_parts(
    item: dict[str, Any],
    parts: list[tuple[str, str]],
    snapshot: dict[str, Any],
) -> None:
    pages: dict[str, str] = {}
    for path, content in parts:
        match = re.search(r"(?:^|/)pages/([^/]+)/page\.json$", path, re.IGNORECASE)
        if not match:
            continue
        page_id = stable_id("page", item["id"], match.group(1))
        try:
            document = json.loads(content)
        except json.JSONDecodeError:
            document = {}
        page_name = str(document.get("displayName") or document.get("name") or match.group(1))
        pages[match.group(1)] = page_id
        snapshot["reportPages"].append({"id": page_id, "reportId": item["id"], "name": page_name})

    for path, content in parts:
        match = re.search(r"(?:^|/)pages/([^/]+)/visuals/([^/]+)/visual\.json$", path, re.IGNORECASE)
        if not match:
            continue
        page_id = pages.get(match.group(1))
        if not page_id:
            continue
        try:
            visual_doc = json.loads(content)
        except json.JSONDecodeError:
            visual_doc = {}
        visual_config = visual_doc.get("visual", visual_doc)
        visual_type = str(visual_config.get("visualType", "unknown"))
        references: dict[tuple[str, str], dict[str, str]] = {}

        def find_references(value: Any) -> None:
            if isinstance(value, dict):
                for key, child in value.items():
                    if key.lower() in {"column", "measure"} and isinstance(child, dict):
                        object_name = child.get("Property") or child.get("property") or child.get("Name") or child.get("name")
                        table_name = child.get("Entity") or child.get("entity")
                        if object_name:
                            kind = "measure" if key.lower() == "measure" else "column"
                            references[(str(table_name or ""), str(object_name))] = {
                                **({"tableName": str(table_name)} if table_name else {}),
                                "objectName": str(object_name),
                                "objectType": kind,
                            }
                    find_references(child)
            elif isinstance(value, list):
                for child in value:
                    find_references(child)
            elif isinstance(value, str) and value[:1] in "[{":
                try:
                    find_references(json.loads(value))
                except json.JSONDecodeError:
                    pass

        find_references(visual_doc)
        snapshot["visuals"].append({
            "id": stable_id("visual", item["id"], match.group(1), match.group(2)),
            "pageId": page_id,
            "name": str(visual_config.get("name") or match.group(2)),
            "type": visual_type,
            "references": list(references.values()),
        })


def relation_response(
    api: FabricApi,
    workspace_id: str,
    item: dict[str, Any],
    direction: str,
) -> dict[str, Any]:
    url = (
        f"{api.api_root}/workspaces/{urllib.parse.quote(workspace_id)}"
        f"/items/{urllib.parse.quote(item['id'])}/relations/{direction}?beta=true"
    )
    _, body, _ = api.request("GET", url)
    return body if isinstance(body, dict) else {}


def export_snapshot(workspace_ids: list[str], output_path: Path, api_root: str) -> None:
    api = FabricApi(get_token(), api_root)
    snapshot: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "workspaces": [],
        "items": [],
        "relations": [],
        "tables": [],
        "columns": [],
        "measures": [],
        "reportPages": [],
        "visuals": [],
    }
    warnings: list[str] = []
    all_items: list[tuple[str, dict[str, Any]]] = []

    for workspace_id in workspace_ids:
        encoded_id = urllib.parse.quote(workspace_id)
        _, workspace, _ = api.request("GET", f"{api.api_root}/workspaces/{encoded_id}")
        if not isinstance(workspace, dict):
            raise RuntimeError(f"Could not read workspace {workspace_id}.")
        snapshot["workspaces"].append({
            "id": workspace_id,
            "name": workspace.get("displayName", workspace_id),
        })
        items = api.get_all(f"{api.api_root}/workspaces/{encoded_id}/items")
        for item in items:
            item_record = {
                "id": str(item["id"]),
                "workspaceId": workspace_id,
                "name": str(item.get("displayName", item["id"])),
                "type": item_type(str(item.get("type", ""))),
            }
            snapshot["items"].append(item_record)
            all_items.append((workspace_id, item_record))

    item_ids = {item["id"] for _, item in all_items}
    item_by_id = {item["id"]: item for _, item in all_items}
    workspace_ids = {workspace["id"] for workspace in snapshot["workspaces"]}
    relation_keys: set[tuple[str, str, str]] = set()
    for workspace_id, item in all_items:
        for direction in ("upstream", "downstream"):
            try:
                response = relation_response(api, workspace_id, item, direction)
                for workspace in response.get("workspaces", []):
                    if not isinstance(workspace, dict) or not workspace.get("id"):
                        continue
                    related_workspace_id = str(workspace["id"])
                    if related_workspace_id not in workspace_ids:
                        snapshot["workspaces"].append({
                            "id": related_workspace_id,
                            "name": str(workspace.get("displayName", related_workspace_id)),
                        })
                        workspace_ids.add(related_workspace_id)
                for related_item in response.get("items", []):
                    if not isinstance(related_item, dict) or not related_item.get("id"):
                        continue
                    related_item_id = str(related_item["id"])
                    related_workspace_id = str(related_item.get("workspaceId", ""))
                    if related_workspace_id and related_workspace_id not in workspace_ids:
                        snapshot["workspaces"].append({"id": related_workspace_id, "name": related_workspace_id})
                        workspace_ids.add(related_workspace_id)
                    if related_item_id not in item_by_id and related_workspace_id:
                        record = {
                            "id": related_item_id,
                            "workspaceId": related_workspace_id,
                            "name": str(related_item.get("displayName", related_item_id)),
                            "type": item_type(str(related_item.get("type", ""))),
                        }
                        item_by_id[related_item_id] = record
                        snapshot["items"].append(record)
                        item_ids.add(related_item_id)
                for relation in response.get("relations", []):
                    if not isinstance(relation, dict):
                        continue
                    source = relation.get("dependentOnItemId")
                    target = relation.get("itemId")
                    normalized = normalize_relation(relation)
                    if normalized and source in item_ids and target in item_ids:
                        key = (normalized["fromId"], normalized["toId"], normalized["kind"])
                        if key not in relation_keys:
                            snapshot["relations"].append(normalized)
                            relation_keys.add(key)
            except Exception as error:  # Restricted preview relation endpoints are expected in some tenants.
                warnings.append(f"{item['name']}: {direction} relations unavailable: {error}")

        if item["type"] not in ("SemanticModel", "Report"):
            continue
        try:
            definition = api.get_definition(workspace_id, item["id"])
            parts = extract_definition_parts(definition)
            if item["type"] == "SemanticModel":
                tmdl_entities(item, parts, snapshot)
            else:
                parse_report_parts(item, parts, snapshot)
        except Exception as error:  # Keep the inventory useful when definition access is denied.
            warnings.append(f"{item['name']}: item definition unavailable: {error}")

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(snapshot, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    for warning in warnings:
        print(f"Warning: {warning}", file=sys.stderr)
    print(
        f"Wrote {output_path}: {len(snapshot['items'])} items, {len(snapshot['tables'])} tables, "
        f"{len(snapshot['columns'])} columns, {len(snapshot['measures'])} measures, "
        f"{len(snapshot['reportPages'])} pages, {len(snapshot['visuals'])} visuals.",
        file=sys.stderr,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--workspace-id",
        action="append",
        required=True,
        help="Fabric workspace ID to include. Repeat for multiple workspaces.",
    )
    parser.add_argument("--output", type=Path, default=Path("lineage-snapshot.json"))
    parser.add_argument("--api-root", default=API_ROOT, help=argparse.SUPPRESS)
    args = parser.parse_args()
    try:
        export_snapshot(args.workspace_id, args.output, args.api_root)
        return 0
    except (RuntimeError, OSError, ValueError) as error:
        print(f"Export failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
