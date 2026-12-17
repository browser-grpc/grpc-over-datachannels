import { Record } from "../../js/src/kafka_pb.js";
const record = new Record({ value: new TextEncoder().encode("order-42") });
const decoded = Record.decode(Record.encode(record));
console.log(new TextDecoder().decode(decoded.value));