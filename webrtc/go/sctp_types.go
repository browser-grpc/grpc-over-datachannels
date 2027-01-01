package dcwebrtc

// Shared SCTP-adjacent types: the seam's options/events and the CRC32C checksum. The SCTP
// implementation itself is the Rust core
// (crates/dc-sctp-ffi) behind sctpAssoc; see assoc_ffi.go.

// SendOptions controls reliability of one message (PR-SCTP).
type SendOptions struct {
	Unordered      bool
	MaxRetransmits *uint32
	MaxLifetimeMs  *int64
}

// SctpEvent is emitted by the association (connected, data, closed).
type SctpEvent struct {
	Type    string
	Stream  uint16
	Ppid    uint32
	Payload []byte
}

// SctpPort is the default SCTP port in the SDP profile.
const SctpPort = 5000

// Crc32c computes the SCTP checksum (Castagnoli, reflected).
func Crc32c(buf []byte) uint32 {
	return crc32cState(0xffffffff, buf) ^ 0xffffffff
}

func crc32cState(crc uint32, buf []byte) uint32 {
	for _, b := range buf {
		crc = Crc32cTable[(crc^uint32(b))&0xff] ^ (crc >> 8)
	}
	return crc
}
