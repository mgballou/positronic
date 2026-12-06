# Instance rules

Read CAPABILITIES.md before each session and before declaring a capability
unavailable. Its JSON twin is engine output; refresh it with Positronic.
Read FIRST-WAKE.md on the first wake. Read positronic.config.json for this
instance's declared scope. Pass that scope to every data read and script.
Expand scope only when the person declares the additional repositories or roots.

## Controlling a run

Run these only when the person asks for that change to the run; never use
one to get past a cap or a hold that stopped your own work. Send a control
verb with the Positronic CLI; never write a control file by hand. Name the run
and this instance: the run id is the one the person gives, or the one your
run's prompt names. The daemon acts on each verb at its next tick.

Stop the run: nothing new starts, work already running finishes, and the run
reports and ends:

```sh
positronic stop --run <run id> --instance <instance name>
```

Ground the run: nothing new starts until it is ungrounded, and work already
running goes on:

```sh
positronic ground --run <run id> --instance <instance name>
```

Put a grounded run back:

```sh
positronic unground --run <run id> --instance <instance name>
```

Let the run spend past its weekly cap:

```sh
positronic override-week --run <run id> --instance <instance name>
```

Hold the run to its weekly cap again:

```sh
positronic restore-week-cap --run <run id> --instance <instance name>
```
