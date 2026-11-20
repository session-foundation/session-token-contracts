# The image is chosen before the repository is cloned, so node's version can't be read from
# .tool-versions: keep the two in step.
node_image = "docker.io/node:22.23.4-trixie"

events = ["push", "pull_request", "manual"]

apt_get = "apt-get -o=Dpkg::Use-Pty=0 -q"

def workflow(name, commands):
    return {
        "name": name,
        "labels": {"platform": "linux/amd64", "backend": "docker"},
        "when": [{"event": events}],
        "steps": [{
            "name": "test",
            "image": node_image,
            "environment": {"COREPACK_ENABLE_DOWNLOAD_PROMPT": "0"},
            "commands": [
                'echo "Building on $${CI_MACHINE}"',
                # corepack provides the pnpm that package.json's packageManager pins.
                "corepack enable",
                "pnpm install",
            ] + commands,
        }],
    }

def main(ctx):
    return [
        workflow("Hardhat Unit Tests", ["pnpm test"]),
        workflow("C++ Tests", [
            apt_get + " update",
            apt_get + " install --no-install-recommends -y " +
            "cmake build-essential libssl-dev libcurl4-openssl-dev ninja-build",
            "pnpm build",
            # The deploy script and the tests reach the node at localhost, so it runs inside this
            # step: as a service it would be at a hostname of its own.
            "pnpm hardhat-node &",
            "until curl -s -o /dev/null http://127.0.0.1:8545; do sleep 1; done",
            "pnpm deploy-local",
            "cmake -S test/cpp -B test/cpp/build -G Ninja",
            "cmake --build test/cpp/build --parallel 6 --verbose",
            "ctest --test-dir test/cpp/build -VV --repeat until-pass:2",
        ]),
    ]
