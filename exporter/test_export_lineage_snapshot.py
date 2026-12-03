import unittest

from export_lineage_snapshot import normalize_relation, tmdl_entities


class SnapshotExtractionTests(unittest.TestCase):
    def test_extracts_named_m_query_dependencies(self) -> None:
        clean_sales = '''table "Clean Sales"
partition "Clean Sales" = m
    mode: import
    source =
        let
    Source = #"Raw Sales"
        in
            Source
'''
        raw_sales = '''table "Raw Sales"
partition "Raw Sales" = m
    mode: import
    source =
        #table({}, {})
'''
        snapshot = {"tables": [], "columns": [], "measures": []}
        tmdl_entities(
    {"id": "model-id"},
    [("clean.tmdl", clean_sales), ("raw.tmdl", raw_sales)],
    snapshot,
        )
        table_by_name = {table["name"]: table for table in snapshot["tables"]}

        self.assertEqual(
    table_by_name["Clean Sales"]["dependencyIds"],
    [table_by_name["Raw Sales"]["id"]],
        )

    def test_normalizes_fabric_relation_direction(self) -> None:
        relation = normalize_relation({
            "itemId": "consumer-id",
            "dependentOnItemId": "source-id",
            "relationType": "PushData",
        })

        self.assertEqual(relation["fromId"], "source-id")
        self.assertEqual(relation["toId"], "consumer-id")
        self.assertEqual(relation["kind"], "PushData")

    def test_ignores_invalid_or_self_relations(self) -> None:
        self.assertIsNone(normalize_relation({"itemId": "same", "dependentOnItemId": "same"}))
        self.assertIsNone(normalize_relation({"itemId": "consumer-id"}))


if __name__ == "__main__":
    unittest.main()
