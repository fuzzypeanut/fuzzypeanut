// Starts VersityGW, which reads its root credentials only from the environment or from flags. An installation keeps them
// in files, so that neither the container's definition nor its command line shows them. This program reads the two files,
// creates the bucket directory FP_BUCKET if one is named, and then becomes versitygw with the arguments it was given.
package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

const (
	gateway = "/usr/local/bin/versitygw"
	secrets = "/tls"
	data    = "/data"
)

// environment returns BASE with the two credentials of DIRECTORY, which replace any that BASE holds.
func environment(base []string, directory string) ([]string, error) {
	result := []string{}
	for _, entry := range base {
		if !strings.HasPrefix(entry, "ROOT_ACCESS_KEY") && !strings.HasPrefix(entry, "ROOT_SECRET_") {
			result = append(result, entry)
		}
	}
	for _, credential := range [][2]string{{"ROOT_ACCESS_KEY", "access"}, {"ROOT_SECRET_KEY", "secret"}} {
		content, err := os.ReadFile(filepath.Join(directory, credential[1]))
		if err != nil {
			return nil, err
		}
		value := strings.TrimRight(string(content), "\n")
		if value == "" {
			return nil, fmt.Errorf("%s is empty", filepath.Join(directory, credential[1]))
		}
		result = append(result, credential[0]+"="+value)
	}
	return result, nil
}

// bucket creates the directory of the bucket NAME in ROOT, unless it exists. An empty name asks for none.
func bucket(root, name string) error {
	if name == "" {
		return nil
	}
	if name != filepath.Base(name) || name == "/" || strings.HasPrefix(name, ".") {
		return fmt.Errorf("FP_BUCKET is not a bucket name: %q", name)
	}
	if err := os.Mkdir(filepath.Join(root, name), 0o755); err != nil && !os.IsExist(err) {
		return err
	}
	return nil
}

func main() {
	variables, err := environment(os.Environ(), secrets)
	if err == nil {
		err = bucket(data, os.Getenv("FP_BUCKET"))
	}
	if err == nil {
		err = syscall.Exec(gateway, append([]string{gateway}, os.Args[1:]...), variables)
	}
	fmt.Fprintln(os.Stderr, "The object storage cannot start:", err)
	os.Exit(1)
}
