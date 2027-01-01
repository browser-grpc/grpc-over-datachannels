// Check the typed corpus independently with Google's generated and dynamic protobuf
// runtime. Neither the grpc-dc plugins nor any grpc-dc codecs are imported.
package main

import (
	"bytes"
	"encoding/hex"
	"fmt"
	"log"
	"os"
	"strings"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protodesc"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/reflect/protoregistry"
	"google.golang.org/protobuf/types/descriptorpb"
	"google.golang.org/protobuf/types/dynamicpb"
)

func check(err error) {
	if err != nil {
		log.Fatal(err)
	}
}

func messageType(path string, name protoreflect.FullName) protoreflect.MessageType {
	if path == "-" {
		t, err := protoregistry.GlobalTypes.FindMessageByName(name)
		check(err)
		return t
	}
	data, err := os.ReadFile(path)
	check(err)
	var set descriptorpb.FileDescriptorSet
	check(proto.Unmarshal(data, &set))
	files, err := protodesc.NewFiles(&set)
	check(err)
	desc, err := files.FindDescriptorByName(name)
	check(err)
	md, ok := desc.(protoreflect.MessageDescriptor)
	if !ok {
		log.Fatal("expected a message")
	}
	return dynamicpb.NewMessageType(md)
}

func main() {
	log.SetFlags(0)
	if len(os.Args) != 4 {
		log.Fatal("usage: protobuf-oracle descriptors.bin|- message vectors.txt")
	}
	mt := messageType(os.Args[1], protoreflect.FullName(os.Args[2]))
	text, err := os.ReadFile(os.Args[3])
	check(err)
	lines := strings.Split(strings.TrimSpace(string(text)), "\n")
	for i, line := range lines {
		src, expected, found := strings.Cut(line, " ")
		if !found {
			log.Fatalf("bad vector %d", i+1)
		}
		input, err := hex.DecodeString(src)
		check(err)
		m := mt.New().Interface()
		err = proto.Unmarshal(input, m)
		if expected == "-" {
			if err == nil {
				log.Fatalf("Google protobuf accepted invalid vector %d", i+1)
			}
			continue
		}
		if err != nil {
			log.Fatalf("vector %d: %v", i+1, err)
		}
		want, err := hex.DecodeString(expected)
		check(err)
		got, err := (proto.MarshalOptions{Deterministic: true}).Marshal(m)
		check(err)
		if !bytes.Equal(got, want) {
			log.Fatalf("Google protobuf differs for vector %d (%d bytes)", i+1, len(input))
		}
	}
	fmt.Printf("Google protobuf: %d vectors verified for %s\n", len(lines), mt.Descriptor().FullName())
}
