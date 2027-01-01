"""Stage matching Maven artifacts for GitHub Pages. Only the workflow commits."""
from pathlib import Path
import datetime
import hashlib
import json
import xml.etree.ElementTree as xml

version = json.loads(Path("RELEASE.json").read_text())["version"].removeprefix("v")
group = "io.github.browser-grpc"
base = Path("docs/maven/io/github/browser-grpc")
modules = {"grpc-dc": "java", "kafka-grpc": "packages/kafka-java", "eventbus-grpc": "packages/eventbus-java"}


def checksums(data):
    # Maven repository sidecar formats for artifact checksums.
    for algo in ("md5", "sha1", "sha256"):
        yield "." + algo, (hashlib.new(algo, data).hexdigest() + "\n").encode()


def assets(name, folder):
    pom = folder / "pom.xml"
    project = xml.parse(pom).getroot()
    for field, expected in (("artifactId", name), ("groupId", group), ("version", version)):
        if project.findtext("{*}" + field) != expected:
            raise ValueError(f"{pom} has a different {field}")
    prefix = f"{name}-{version}"
    files = {prefix + ".pom": pom.read_bytes()}
    for suffix in (".jar", "-javadoc.jar", "-sources.jar"):
        filename = prefix + suffix
        files[filename] = (folder / "target" / filename).read_bytes()
    for filename, data in list(files.items()):
        if not data:
            raise ValueError(f"empty {filename}")
        for suffix, checksum in checksums(data):
            files[filename + suffix] = checksum
    return files


def index(name):
    file = base / name / "maven-metadata.xml"
    versions = []
    if file.exists():
        versions = [v.text for v in xml.parse(file).findall("./versioning/versions/version")]
    if version in versions:
        return
    versions.append(version)
    metadata = xml.Element("metadata")
    xml.SubElement(metadata, "groupId").text = group
    xml.SubElement(metadata, "artifactId").text = name
    info = xml.SubElement(metadata, "versioning")
    for field in ("latest", "release"):
        xml.SubElement(info, field).text = version
    items = xml.SubElement(info, "versions")
    for value in versions:
        xml.SubElement(items, "version").text = value
    now = datetime.datetime.now(datetime.timezone.utc)
    xml.SubElement(info, "lastUpdated").text = now.strftime("%Y%m%d%H%M%S")
    xml.indent(metadata)
    data = xml.tostring(metadata, encoding="UTF-8", xml_declaration=True) + b"\n"
    file.write_bytes(data)
    for suffix, checksum in checksums(data):
        (file.parent / (file.name + suffix)).write_bytes(checksum)


# All comparisons precede the first write. Never replace a versioned artifact.
pending = {}
for name, module in modules.items():
    for filename, data in assets(name, Path(module)).items():
        path = base / name / version / filename
        if path.exists():
            if path.read_bytes() != data:
                raise ValueError(f"published Maven artifact differs: {path}")
        else:
            pending[path] = data
for path, data in pending.items():
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
for name in modules:
    index(name)