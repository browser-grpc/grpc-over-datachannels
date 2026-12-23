// Same asset checks on plain HTTP LAN origins without crypto.subtle.
import {sha256 as hash} from "@noble/hashes/sha256";
import {bytesToHex} from "@noble/hashes/utils";
export const sha256 = bytes => bytesToHex(hash(bytes));
