---
layout: post
title: "Building orctor, part 2: running containers from Go"
description: "orctor can now start, stop and check on a Docker container from Go. Part 2: the runtime interface, the three methods behind it, and how Docker's states map to orctor's."
series: "Building an orchestrator in Go"
part: 2
reading: 6
---

In [part 1]({{ '/blog/orctor-what-is-an-orchestrator/' | relative_url }}) orctor was just empty structs. Now it can do one real thing: **run a container**.

Start it. Stop it. Ask how it's doing. That's this whole part.

The code is on [GitHub](https://github.com/theaveasso/Orctor).

## The plan

The worker needs to run tasks. But I don't want the worker to know about Docker.

So there are two pieces:

1. **An interface** that says what the worker needs.
2. **A Docker version** of that interface.

```
internal/
├── runtime/
│   ├── runtime.go      the interface
│   └── docker/
│       └── docker.go   the Docker version
├── task/               plain data
└── worker/             uses the interface, never Docker
```

## The interface

Three methods. That's all a worker needs from a container runtime:

```go
type Runtime interface {
	Run(ctx context.Context, cfg task.Config) (string, error)
	Stop(ctx context.Context, containerID string) error
	Inspect(ctx context.Context, containerID string) (task.State, error)
}
```

Why bother with an interface?

- **Testing.** I can give the worker a fake runtime. No Docker needed to test it.
- **Swapping.** If I ever try containerd or Podman, only one package changes.
- **Smaller worker.** The worker code stays about tasks, not Docker details.

Every method takes a `ctx`. That lets the caller cancel a slow image pull, for example when a task is stopped halfway through starting.

## Task config

A task needs settings: which image, how much memory, which command. Those live in `task.Config`:

```go
type Config struct {
	Name          string
	Image         string
	Cmd           []string
	Env           []string
	Cpu           float64
	Memory        int64
	Disk          int64
	ExposedPorts  network.PortSet
	RestartPolicy string
}

type Task struct {
	Config
	ID          uuid.UUID
	ContainerID string
	State       State
	// ...
}
```

`Task` **embeds** `Config`. Go has no inheritance, but embedding is close enough here:

- `t.Image` just works. The field is "promoted" up from `Config`.
- `rt.Run(ctx, t.Config)` hands over only the settings, not the whole task.

Two IDs, on purpose:

- `ID` is orctor's ID for the task.
- `ContainerID` is Docker's ID for the container. The worker needs it to stop and inspect later.

## Run

Four steps:

1. **Pull** the image.
2. **Build** the settings.
3. **Create** the container.
4. **Start** it.

```go
func (d *Docker) Run(ctx context.Context, cfg task.Config) (string, error) {
	resp, err := d.client.ImagePull(ctx, cfg.Image, client.ImagePullOptions{})
	if err != nil {
		return "", fmt.Errorf("docker pull %s: %w", cfg.Image, err)
	}
	defer resp.Close()
	if err := resp.Wait(ctx); err != nil {
		return "", fmt.Errorf("docker pull %s: %w", cfg.Image, err)
	}

	// ... build config and hostConfig ...

	created, err := d.client.ContainerCreate(ctx, client.ContainerCreateOptions{
		Name: cfg.Name, Config: config, HostConfig: hostConfig,
	})
	if err != nil {
		return "", fmt.Errorf("docker create %s: %w", cfg.Image, err)
	}

	if _, err := d.client.ContainerStart(ctx, created.ID, client.ContainerStartOptions{}); err != nil {
		return created.ID, fmt.Errorf("docker start %s: %w", cfg.Image, err)
	}

	return created.ID, nil
}
```

Things that tripped me up:

- **A pull isn't done when `ImagePull` returns.** It returns a stream. The image is only there once you read it to the end. `resp.Wait(ctx)` does that.
- **An empty restart policy is not valid.** Docker wants `"no"`, not `""`. So `Run` swaps `""` for `"no"`.
- **CPU is in billionths.** Docker counts CPU in `NanoCPUs`. One CPU is `1_000_000_000`.
- **If start fails, still return the ID.** The container exists, it just didn't start. The caller needs the ID to clean it up.

And one bug I wrote myself:

```go
created.ID = containerID   // wrong way round
```

`containerID` was still empty. This line wiped out the ID Docker just gave me. Then `Start` got `""` and failed. The fix was to delete the line and use `created.ID` directly.

## Stop

Two steps: **stop**, then **remove**.

```go
func (d *Docker) Stop(ctx context.Context, containerID string) error {
	if _, err := d.client.ContainerStop(ctx, containerID, client.ContainerStopOptions{}); err != nil {
		if cerrdefs.IsNotFound(err) {
			return nil
		}
		return fmt.Errorf("docker stop %s: %w", containerID, err)
	}

	if _, err := d.client.ContainerRemove(ctx, containerID, client.ContainerRemoveOptions{RemoveVolumes: true}); err != nil {
		return fmt.Errorf("docker remove %s: %w", containerID, err)
	}
	return nil
}
```

Two decisions:

- **Remove after stop.** Otherwise stopped containers pile up in `docker ps -a`.
- **"Not found" counts as stopped.** If the container is already gone, the job is done. Return `nil`.

That second one makes `Stop` **safe to call twice**. That matters later. The manager will resend a stop when it's not sure the first one landed.

## Inspect

Docker has its own words for container states. orctor has five. `Inspect` translates:

| Docker says | orctor state |
|---|---|
| `created` | Scheduled |
| `running` | Running |
| `exited`, code 0 | Completed |
| `exited`, non-zero or out of memory | Failed |
| `removing` | Completed |
| `dead` | Failed |
| anything else | error |

```go
switch s.Status {
case container.StateCreated:
	return task.Scheduled, nil
case container.StateRunning:
	return task.Running, nil
case container.StateExited:
	if s.ExitCode == 0 && !s.OOMKilled {
		return task.Completed, nil
	}
	return task.Failed, nil
// ...
default:
	return task.Failed, fmt.Errorf("docker inspect %s: unknown docker state %q", containerID, s.Status)
}
```

Why these choices:

- **Use Docker's constants, not strings.** A typo in `container.StateRunning` won't compile. A typo in `"runing"` compiles and never matches.
- **Out of memory is a failure.** A process killed for using too much memory can still exit with 0. So I check `OOMKilled` too.
- **Unknown state is an error.** If Docker adds a new state, I want to hear about it, not guess.

## A compile-time check

Go has no `implements` keyword. A type fits an interface if it has the right methods. So I add one line to make the compiler check it:

```go
var _ runtime.Runtime = (*Docker)(nil)
```

If a method is missing or has the wrong shape, the build fails on this line. It already caught one mismatch for me: `Inspect` had no return type in the interface.

## Next

The runtime works on its own. Next, the **worker** uses it: take a task off its queue, run it, and keep track of its state.
