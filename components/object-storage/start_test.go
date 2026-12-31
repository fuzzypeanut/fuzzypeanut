package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func credentials(t *testing.T, access, secret string) string {
	t.Helper()
	directory := t.TempDir()
	for name, value := range map[string]string{"access": access, "secret": secret} {
		if err := os.WriteFile(filepath.Join(directory, name), []byte(value), 0o400); err != nil {
			t.Fatal(err)
		}
	}
	return directory
}

func TestCredentialsComeOnlyFromTheFiles(t *testing.T) {
	base := []string{"PATH=/bin", "ROOT_ACCESS_KEY=other", "ROOT_ACCESS_KEY_ID=other", "ROOT_SECRET_KEY=other", "ROOT_SECRET_ACCESS_KEY=other"}
	found, err := environment(base, credentials(t, "name\n", "a b=c$d"))
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"PATH=/bin", "ROOT_ACCESS_KEY=name", "ROOT_SECRET_KEY=a b=c$d"}; !slices.Equal(found, want) {
		t.Fatalf("got %q, want %q", found, want)
	}
}

func TestMissingOrEmptyCredentialsAreRefused(t *testing.T) {
	if _, err := environment(nil, t.TempDir()); err == nil {
		t.Fatal("started without credentials")
	}
	if _, err := environment(nil, credentials(t, "name", "\n")); err == nil {
		t.Fatal("started with an empty secret")
	}
}

func TestBucket(t *testing.T) {
	root := t.TempDir()
	for range 2 { // The second start finds the bucket.
		if err := bucket(root, "fuzzypeanut-files"); err != nil {
			t.Fatal(err)
		}
	}
	if err := bucket(root, ""); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"../outside", "a/b", ".", "..", "/", ".hidden"} {
		if err := bucket(root, name); err == nil {
			t.Fatalf("accepted %q", name)
		}
	}
	if err := bucket(filepath.Join(root, "missing"), "a"); err == nil {
		t.Fatal("a missing volume was not reported")
	}
}
