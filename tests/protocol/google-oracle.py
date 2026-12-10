"""Independent Google protobuf wire codec using pinned official schema descriptors.

This test helper uses the already-installed Python protobuf runtime. It does not
install packages and is not part of the production service.
"""

import base64
import json
import sys
from pathlib import Path

from google.protobuf import descriptor_pb2, descriptor_pool, json_format, message_factory

ROOT = Path(__file__).resolve().parents[2]
SCHEMA = json.loads((ROOT / "proto" / "descriptors.json").read_text(encoding="utf8"))
FILES = {}
MESSAGES = {}

for source in SCHEMA["files"]:
    file = descriptor_pb2.FileDescriptorProto(name=source["name"], package=source["package"], syntax="proto3")
    file.dependency.extend(source["imports"])
    FILES[source["package"]] = file

for name, source in sorted(SCHEMA["messages"].items(), key=lambda item: item[0].count(".")):
    package = source["package"]
    relative = name[len(package) + 1:]
    if "." in relative:
        parent = MESSAGES[name.rsplit(".", 1)[0]]
        message = parent.nested_type.add(name=relative.rsplit(".", 1)[1])
    else:
        message = FILES[package].message_type.add(name=relative)
    MESSAGES[name] = message

for name, source in SCHEMA["enums"].items():
    parent_name, short_name = name.rsplit(".", 1)
    parent = MESSAGES.get(parent_name)
    enum = parent.enum_type.add(name=short_name) if parent is not None else FILES[parent_name].enum_type.add(name=short_name)
    for key, value in source["values"].items():
        enum.value.add(name=key, number=value)

for name, source in SCHEMA["messages"].items():
    message = MESSAGES[name]
    oneofs = {}
    for field in source["fields"]:
        group = field.get("oneof")
        if group and group not in oneofs:
            oneofs[group] = len(message.oneof_decl)
            message.oneof_decl.add(name=group)
    for field in source["fields"]:
        entry = message.field.add(name=field["protoName"], json_name=field["name"], number=field["id"])
        entry.label = descriptor_pb2.FieldDescriptorProto.LABEL_REPEATED if field.get("repeated") else descriptor_pb2.FieldDescriptorProto.LABEL_OPTIONAL
        if field["type"] in SCHEMA["messages"]:
            entry.type = descriptor_pb2.FieldDescriptorProto.TYPE_MESSAGE
            entry.type_name = "." + field["type"]
        elif field["type"] in SCHEMA["enums"]:
            entry.type = descriptor_pb2.FieldDescriptorProto.TYPE_ENUM
            entry.type_name = "." + field["type"]
        else:
            entry.type = getattr(descriptor_pb2.FieldDescriptorProto, "TYPE_" + field["type"].upper())
        if field.get("oneof"):
            entry.oneof_index = oneofs[field["oneof"]]
        if field.get("optional"):
            entry.proto3_optional = True
            entry.oneof_index = len(message.oneof_decl)
            message.oneof_decl.add(name="_" + field["protoName"])
        if field.get("packed") is False:
            entry.options.packed = False

pool = descriptor_pool.DescriptorPool()
pending = list(FILES.values())
while pending:
    remaining = []
    for file in pending:
        try:
            pool.Add(file)
        except TypeError:
            remaining.append(file)
    if len(remaining) == len(pending):
        raise RuntimeError("Official descriptor dependency graph cannot be loaded")
    pending = remaining


def identifiers(value, encode):
    if isinstance(value, list):
        return [identifiers(item, encode) for item in value]
    if isinstance(value, dict):
        result = {}
        for key, item in value.items():
            if key in ("traceId", "spanId", "parentSpanId") and isinstance(item, str):
                result[key] = base64.b64encode(bytes.fromhex(item)).decode() if encode else base64.b64decode(item).hex()
            else:
                result[key] = identifiers(item, encode)
        return result
    return value


request = json.load(sys.stdin)
message = message_factory.GetMessageClass(pool.FindMessageTypeByName(request["type"]))()
if request["operation"] == "encode":
    json_format.ParseDict(identifiers(request["payload"], True), message)
    print(json.dumps({"bytes": base64.b64encode(message.SerializeToString(deterministic=True)).decode()}))
else:
    message.ParseFromString(base64.b64decode(request["bytes"]))
    result = json_format.MessageToDict(message, preserving_proto_field_name=False, use_integers_for_enums=True)
    print(json.dumps(identifiers(result, False)))
