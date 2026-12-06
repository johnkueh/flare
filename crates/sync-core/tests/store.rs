mod common;

use common::{sync, Server};
use serde_json::{json, Value};
use sync_core::{Schema, Store};

const NOW: u64 = 1_760_000_000_000;
const SCHEMA: &str = r#"{"groceries": {"name": "value", "done": "value", "position": "position",
    "tags": "set", "qty": "counter", "parent": "parent", "photo": "blob"}}"#;

fn phone(node: u64) -> Store {
    let mut s = Store::open_in_memory_with_node(node).unwrap();
    s.set_schema(Schema::from_json(SCHEMA).unwrap());
    s.set_wall_clock(Some(NOW));
    s
}

fn names(s: &Store) -> Vec<String> {
    s.list("groceries", Some("position")).unwrap().iter()
        .map(|d| d["name"].as_str().unwrap_or("").to_string()).collect()
}

#[test]
fn reads_fields_through_the_schema() {
    let mut a = phone(1);
    a.put_doc("groceries", "milk", json!({"name": "Milk", "done": false, "tags": ["dairy", "cold"],
        "position": "V"}).as_object().unwrap()).unwrap();
    a.increment("groceries", "milk", "qty", 2.0).unwrap();
    a.increment("groceries", "milk", "qty", 1.0).unwrap();
    a.set_remove("groceries", "milk", "tags", "cold").unwrap();
    assert_eq!(a.get_doc("groceries", "milk").unwrap().unwrap(),
               json!({"id": "milk", "name": "Milk", "done": false, "tags": ["dairy"], "position": "V", "qty": 3}));
    assert!(a.increment("groceries", "milk", "name", 1.0).is_err());
    assert!(a.set_add("groceries", "milk", "qty", "x").is_err());
    // Undeclared fields: a plain value, or a map of sub-keys.
    a.put("other", "x", "title", json!("Hi")).unwrap();
    assert_eq!(a.get_doc("other", "x").unwrap().unwrap(), json!({"id": "x", "title": "Hi"}));
}

#[test]
fn two_phones_converge_and_newer_write_wins() {
    let mut server = Server::new(NOW, 1000);
    let (mut a, mut b) = (phone(1), phone(2));
    a.put_doc("groceries", "milk", json!({"name": "Milk", "position": "V"}).as_object().unwrap()).unwrap();
    sync(&mut a, &mut server);
    sync(&mut b, &mut server);
    assert_eq!(names(&b), ["Milk"]);

    // Both rename offline; b's edit is later.
    a.set_wall_clock(Some(NOW + 1000));
    b.set_wall_clock(Some(NOW + 2000));
    a.put("groceries", "milk", "name", json!("Oat milk")).unwrap();
    b.put("groceries", "milk", "name", json!("Whole milk")).unwrap();
    // Different fields of the same item both survive.
    a.put("groceries", "milk", "done", json!(true)).unwrap();
    for _ in 0..2 {
        sync(&mut b, &mut server);
        sync(&mut a, &mut server);
    }
    for s in [&a, &b] {
        let doc = s.get_doc("groceries", "milk").unwrap().unwrap();
        assert_eq!((doc["name"].clone(), doc["done"].clone()), (json!("Whole milk"), json!(true)));
    }
}

#[test]
fn counters_and_sets_keep_every_device_s_edits() {
    let mut server = Server::new(NOW, 1000);
    let (mut a, mut b) = (phone(1), phone(2));
    a.put("groceries", "eggs", "name", json!("Eggs")).unwrap();
    sync(&mut a, &mut server);
    sync(&mut b, &mut server);
    a.increment("groceries", "eggs", "qty", 6.0).unwrap();
    b.increment("groceries", "eggs", "qty", 12.0).unwrap();
    a.set_add("groceries", "eggs", "tags", "free-range").unwrap();
    b.set_add("groceries", "eggs", "tags", "large").unwrap();
    for _ in 0..2 {
        sync(&mut a, &mut server);
        sync(&mut b, &mut server);
    }
    for s in [&a, &b] {
        assert_eq!(s.counter("groceries", "eggs", "qty").unwrap(), 18.0);
        assert_eq!(s.members("groceries", "eggs", "tags").unwrap(), ["free-range", "large"]);
    }
}

#[test]
fn whole_record_saves_only_write_what_changed() {
    let mut server = Server::new(NOW, 1000);
    let (mut a, mut b) = (phone(1), phone(2));
    let record = |name: &str, done: bool| {
        json!({"name": name, "done": done, "tags": ["dairy"], "position": "V", "photo": null})
    };
    a.put_doc("groceries", "milk", record("Milk", false).as_object().unwrap()).unwrap();
    sync(&mut a, &mut server);
    sync(&mut b, &mut server);
    assert_eq!(a.pending_count().unwrap(), 0);

    // Saving the same record again writes nothing, numbers by value.
    a.put_doc("groceries", "milk", record("Milk", false).as_object().unwrap()).unwrap();
    assert_eq!(a.pending_count().unwrap(), 0);
    a.put_doc("groceries", "n", json!({"name": "N", "done": 3}).as_object().unwrap()).unwrap();
    sync(&mut a, &mut server);
    a.put_doc("groceries", "n", json!({"done": 3.0}).as_object().unwrap()).unwrap();
    assert_eq!(a.pending_count().unwrap(), 0);

    // Each phone saves its whole record with one field changed; b's save is
    // later. Both edits survive.
    a.set_wall_clock(Some(NOW + 1000));
    b.set_wall_clock(Some(NOW + 2000));
    a.put_doc("groceries", "milk", record("Oat milk", false).as_object().unwrap()).unwrap();
    b.put_doc("groceries", "milk", record("Milk", true).as_object().unwrap()).unwrap();
    assert_eq!((a.pending_count().unwrap(), b.pending_count().unwrap()), (1, 1));
    for _ in 0..2 {
        sync(&mut a, &mut server);
        sync(&mut b, &mut server);
    }
    for s in [&a, &b] {
        let doc = s.get_doc("groceries", "milk").unwrap().unwrap();
        assert_eq!((doc["name"].clone(), doc["done"].clone()), (json!("Oat milk"), json!(true)));
    }

    // A null clears a field that has a value.
    a.put_doc("groceries", "milk", json!({"tags": null}).as_object().unwrap()).unwrap();
    assert_eq!(a.get_doc("groceries", "milk").unwrap().unwrap()["tags"], json!([]));
    // A deleted record is written in full, which brings it back.
    a.delete_doc("groceries", "milk").unwrap();
    a.put_doc("groceries", "milk", record("Oat milk", true).as_object().unwrap()).unwrap();
    assert_eq!(a.get_doc("groceries", "milk").unwrap().unwrap()["name"], json!("Oat milk"));
}

#[test]
fn delete_then_later_edit_brings_it_back() {
    let mut server = Server::new(NOW, 1000);
    let (mut a, mut b) = (phone(1), phone(2));
    a.put("groceries", "x", "name", json!("Basil")).unwrap();
    sync(&mut a, &mut server);
    sync(&mut b, &mut server);
    server.now = NOW + 10;
    a.set_wall_clock(Some(NOW + 10));
    b.set_wall_clock(Some(NOW + 10));
    a.delete_doc("groceries", "x").unwrap();
    assert!(a.get_doc("groceries", "x").unwrap().is_none());
    assert!(a.list("groceries", None).unwrap().is_empty());
    sync(&mut a, &mut server);
    sync(&mut b, &mut server);
    assert!(b.get_doc("groceries", "x").unwrap().is_none());
    // An edit after the delete restores it everywhere.
    server.now = NOW + 20;
    b.set_wall_clock(Some(NOW + 20));
    a.set_wall_clock(Some(NOW + 20));
    b.put("groceries", "x", "done", json!(true)).unwrap();
    sync(&mut b, &mut server);
    sync(&mut a, &mut server);
    assert_eq!(a.get_doc("groceries", "x").unwrap().unwrap()["name"], json!("Basil"));
    // An edit made before the delete (offline) does not.
    server.now = NOW + 30;
    a.set_wall_clock(Some(NOW + 30));
    a.delete_doc("groceries", "x").unwrap();
    sync(&mut a, &mut server);
    b.set_wall_clock(Some(NOW + 25));
    b.put("groceries", "x", "name", json!("Thai basil")).unwrap();
    sync(&mut b, &mut server);
    // b hadn't seen the delete; its edit is older, so the item stays deleted.
    assert!(b.get_doc("groceries", "x").unwrap().is_none());
    assert_eq!(b.get("groceries", "x", "name").unwrap(), None);
}

#[test]
fn server_refuses_parent_loops_and_phone_takes_the_correction() {
    let mut server = Server::new(NOW, 1000);
    let (mut a, mut b) = (phone(1), phone(2));
    for d in ["x", "y"] {
        a.put("groceries", d, "name", json!(d)).unwrap();
    }
    sync(&mut a, &mut server);
    sync(&mut b, &mut server);
    a.set_parent("groceries", "x", "parent", Some("y")).unwrap();
    b.set_parent("groceries", "y", "parent", Some("x")).unwrap();
    sync(&mut a, &mut server);
    // b's local state briefly has a loop; reads still terminate.
    assert_eq!(b.ancestors("groceries", "y", "parent").unwrap(), ["x"]);
    sync(&mut b, &mut server);
    assert!(!server.has_parent_loop("groceries", "parent"));
    for s in [&a, &b] {
        assert_eq!(s.get("groceries", "x", "parent").unwrap(), Some(json!("y")));
        assert_eq!(s.get("groceries", "y", "parent").unwrap(), None);
        assert_eq!(s.ancestors("groceries", "x", "parent").unwrap(), ["y"]);
        assert_eq!(s.children("groceries", "parent", Some("y")).unwrap(), ["x"]);
        assert_eq!(s.children("groceries", "parent", None).unwrap(), ["y"]);
    }
}

#[test]
fn a_phone_with_a_fast_clock_is_corrected_then_writes_normally() {
    let mut server = Server::new(NOW, 1000);
    let mut a = phone(1);
    a.set_wall_clock(Some(NOW + 3_600_000)); // an hour ahead
    a.put("groceries", "x", "name", json!("Salt")).unwrap();
    sync(&mut a, &mut server);
    // Refused: too far ahead. The correction removes it locally.
    assert!(a.get_doc("groceries", "x").unwrap().is_none());
    // The clock now follows the server's, so the next write goes through.
    a.put("groceries", "x", "name", json!("Salt")).unwrap();
    sync(&mut a, &mut server);
    assert_eq!(a.get_doc("groceries", "x").unwrap().unwrap()["name"], json!("Salt"));
}

#[test]
fn rewriting_a_path_while_its_push_is_out_keeps_the_new_write() {
    let mut server = Server::new(NOW, 1000);
    let mut a = phone(1);
    a.put("groceries", "x", "name", json!("A")).unwrap();
    let body = a.take_push().unwrap().unwrap();
    assert!(a.take_push().unwrap().is_none(), "one push at a time");
    a.put("groceries", "x", "name", json!("B")).unwrap();
    let res = server.push(&body);
    a.ack_push(&res).unwrap();
    assert_eq!(a.pending_count().unwrap(), 1);
    sync(&mut a, &mut server);
    assert_eq!(a.pending_count().unwrap(), 0);
    let mut b = phone(2);
    sync(&mut b, &mut server);
    assert_eq!(b.get("groceries", "x", "name").unwrap(), Some(json!("B")));
}

#[test]
fn lost_push_is_resent() {
    let mut server = Server::new(NOW, 1000);
    let mut a = phone(1);
    a.put("groceries", "x", "name", json!("A")).unwrap();
    let body = a.take_push().unwrap().unwrap();
    server.push(&body); // arrived, but the answer was lost
    a.fail_push();
    let again = a.take_push().unwrap().unwrap();
    assert_eq!(body, again);
    let v = server.version;
    a.ack_push(&server.push(&again)).unwrap();
    assert_eq!(server.version, v, "same op twice changes nothing");
}

#[test]
fn paged_pull_and_reset() {
    let mut server = Server::new(NOW, 3);
    let (mut a, mut b) = (phone(1), phone(2));
    for i in 0..10 {
        a.put("groceries", &format!("i{i}"), "name", json!(format!("Item {i}"))).unwrap();
    }
    sync(&mut a, &mut server);
    for i in 0..10 {
        a.put("groceries", "i0", "name", json!(format!("Item 0 v{i}"))).unwrap();
        sync(&mut a, &mut server);
    }
    sync(&mut b, &mut server);
    assert_eq!(b.list("groceries", None).unwrap().len(), 10);
    assert_eq!(b.cursor().unwrap(), server.version);

    // b has an unpushed edit when the server is rebuilt: 10 entries, so
    // 10 versions, behind b's cursor of 20.
    b.put("groceries", "local", "name", json!("Mine")).unwrap();
    server.rebuild();
    assert!(b.cursor().unwrap() > server.version);
    let res = server.changes(b.cursor().unwrap());
    let out = b.apply_pull(&res).unwrap();
    assert!(out.reset);
    sync(&mut b, &mut server);
    let docs = b.list("groceries", None).unwrap();
    assert!(docs.iter().any(|d| d["id"] == json!("local")), "pending edit survives a reset");
}

#[test]
fn reopening_keeps_node_and_clock() {
    let dir = std::env::temp_dir().join(format!("sync-core-test-{}", std::process::id()));
    let path = dir.with_extension("db");
    let _ = std::fs::remove_file(&path);
    let (node, t) = {
        let mut s = Store::open(path.to_str().unwrap()).unwrap();
        s.set_wall_clock(Some(NOW));
        s.put("c", "d", "f", json!(1)).unwrap();
        let body: Value = serde_json::from_str(&s.take_push().unwrap().unwrap()).unwrap();
        (s.node_id(), body["ops"][0]["t"].as_str().unwrap().to_string())
    };
    let mut s = Store::open(path.to_str().unwrap()).unwrap();
    assert_eq!(s.node_id(), node);
    s.set_wall_clock(Some(NOW - 5000)); // clock went backwards
    s.put("c", "d", "f", json!(2)).unwrap();
    let body: Value = serde_json::from_str(&s.take_push().unwrap().unwrap()).unwrap();
    assert!(body["ops"][0]["t"].as_str().unwrap() > t.as_str());
    drop(s);
    let _ = std::fs::remove_file(&path);
}

#[test]
fn lists_a_range_of_ids() {
    let mut a = phone(1);
    for id in ["2026-12-04", "2026-12-05", "2026-12-05-k3f9", "2026-12-06", "2026-12-07"] {
        a.put_doc("groceries", id, json!({"name": id}).as_object().unwrap()).unwrap();
    }
    a.delete_doc("groceries", "2026-12-06").unwrap();
    let ids = |from: Option<&str>, to: Option<&str>| -> Vec<String> {
        a.list_between("groceries", from, to, None).unwrap().iter()
            .map(|d| d["id"].as_str().unwrap().to_string()).collect()
    };
    assert_eq!(ids(Some("2026-12-05"), Some("2026-12-06")), ["2026-12-05", "2026-12-05-k3f9"]);
    assert_eq!(ids(Some("2026-12-05"), Some("2026-12-05\u{10FFFF}")), ["2026-12-05", "2026-12-05-k3f9"]);
    assert_eq!(ids(None, Some("2026-12-04")), ["2026-12-04"]);
    assert_eq!(ids(Some("2026-12-07"), None), ["2026-12-07"]);
    assert_eq!(ids(None, None).len(), a.list("groceries", None).unwrap().len());
}
