"""Identify one exact Linux OCI image and verify its attached evidence."""
import hashlib
import json
import re
import sys
import tarfile

def describe(archive, architecture):
    with tarfile.open(archive, "r:") as store:
        def read(path):
            with store.extractfile(path) as stream:
                return stream.read()

        def blob(descriptor):
            digest = descriptor["digest"]
            if not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
                raise ValueError("Invalid descriptor digest")
            content = read("blobs/sha256/" + digest.split(":")[1])
            if len(content) != descriptor["size"] or "sha256:" + hashlib.sha256(content).hexdigest() != digest:
                raise ValueError("OCI descriptor does not match bytes")
            return content

        index = json.loads(read("index.json"))
        descriptors = index["manifests"]
        if len(descriptors) == 1 and descriptors[0]["mediaType"] == "application/vnd.oci.image.index.v1+json":
            descriptors = json.loads(blob(descriptors[0]))["manifests"]
        images = [d for d in descriptors if d.get("platform", {}).get("os") == "linux"
                  and d["platform"].get("architecture") == architecture]
        image, = images
        manifest = json.loads(blob(image))
        config = json.loads(blob(manifest["config"]))
        if (config["os"], config["architecture"]) != ("linux", architecture):
            raise ValueError("Image platform mismatch")
        for layer in manifest["layers"]:
            blob(layer)
        predicates = set()
        for record in descriptors:
            tags = record.get("annotations", {})
            if tags.get("vnd.docker.reference.type") != "attestation-manifest":
                continue
            if tags.get("vnd.docker.reference.digest") != image["digest"]:
                continue
            for layer in json.loads(blob(record))["layers"]:
                statement = json.loads(blob(layer))
                if not any(s["digest"].get("sha256") == image["digest"].split(":")[1]
                           for s in statement["subject"]):
                    raise ValueError("Attestation does not describe the image")
                predicates.add(statement["predicateType"])
        if "https://spdx.dev/Document" not in predicates or not any(
            p.startswith("https://slsa.dev/provenance/") for p in predicates
        ):
            raise ValueError("SBOM or provenance missing")
        return image["digest"]


if __name__ == "__main__":
    print(describe(*sys.argv[1:]))
