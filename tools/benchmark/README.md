# Prism desktop benchmark

Requires Windows and PowerShell 7. Running the script without arguments lists the size of installed application files. It never opens a browser in this mode.

```powershell
.\tools\benchmark\Measure-Prism.ps1
```

For a live comparison, build the benchmark-enabled Windows bundle from this source, install Brave and Firefox, and quit all three browsers. Save your work first. Keep Windows power settings and display scale unchanged across trials. Disconnect from the internet for an offline comparison. The fixture and measurement script only use loopback, but individual browsers can make background requests when online.

```powershell
.\tools\benchmark\Measure-Prism.ps1 -Run -Rounds 3 -PrismExe .\target\Prism\prism.exe
```

Use `-BraveExe` and `-FirefoxExe` for nonstandard installations. Missing browsers are skipped and named explicitly. Live trials require Prism and at least one other browser. Older Prism releases, including build 6, are rejected because they cannot isolate a benchmark profile. Do not copy the bundle marker to an old release.

Each trial opens one real browser window on the same small local web page, using an empty temporary profile. Leave that tab visible and untouched. Close only the test window when the terminal prompts you. No clicks or keystrokes are generated. The script never kills a process. Trials rotate the launch order. If a browser opens additional tabs, shows a welcome or security prompt, or opens behind another window, discard that run.

## GitHub-hosted Windows runners

Use PowerShell 7 with the freshly built bundle and both comparison browsers installed.

```powershell
.\tools\benchmark\Measure-Prism.ps1 -Run -Ci -PrismExe .\dist\Prism\prism.exe -Rounds 3
```

The `-Ci` switch checks the hosted Windows runner environment, requires all three browsers and closes only the test process's main window or a single direct child running the same executable. A window that cannot be identified or closed normally causes a failure. The script writes `prism-benchmark.json` in `RUNNER_TEMP` and adds medians to the GitHub step summary. These results describe that runner.

## Reading the results

- **ApplicationMiB** sums file lengths under the application directory, excluding Brave’s cached installer and old versions. Profiles are separate. Disk size and RAM measure different things.
- **ReadyMs** measures process launch through a loopback callback after the document loads and two animation frames run. This includes first-run setup and is sensitive to scheduling. Windows file caches are left intact.
- **PrivateWorkingSetMiB** counts resident private memory across the browser’s process tree, avoiding double-counting shared pages. **PrivateCommitMiB** reports private committed memory, which may include nonresident pages. Neither includes dedicated GPU memory.
- The script takes the median of five Windows process-counter snapshots roughly one second apart starting ten seconds after page readiness. Repeated rounds report the median across trials.

The workload measures one lightweight foreground tab. It cannot establish how the browsers compare with many tabs, video playback, extensions or sleeping tabs. Benchmark results are printed locally. Temporary profiles are removed only after the browser exits. If a trial fails and its process is still open, the script prints the retained profile path.
