using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.CompilerServices;
using System.Threading.Tasks;
using Newtonsoft.Json.Linq;
using NUnit.Framework;

namespace Shotx.Tests
{
    internal sealed class TestServer : IDisposable
    {
        private readonly string _mode;
        private Process _process;

        public TestServer(string mode = null)
        {
            _mode = mode;
            Url = $"http://localhost:{Start()}";
        }

        public string Url { get; }

        // A new process on the same port starts a new memory history.
        public void Restart()
        {
            Dispose();
            Start(new Uri(Url).Port.ToString());
        }

        private string Start(string port = "0")
        {
            var script = Path.Combine(TestDirectory(), "server.mjs");
            _process = Process.Start(new ProcessStartInfo("node", $"{script} {_mode ?? "default"} {port}")
            {
                RedirectStandardOutput = true,
                UseShellExecute = false
            });
            var reported = _process.StandardOutput.ReadLine();
            Assert.That(reported, Does.Match(@"^\d+$"), "test server did not report its port");
            return reported;
        }

        public void Dispose()
        {
            _process.Kill();
            _process.WaitForExit();
            _process.Dispose();
        }

        private static string TestDirectory([CallerFilePath] string path = null) => Path.GetDirectoryName(path);
    }

    internal static class TestSupport
    {
        public static readonly TimeSpan Patience = TimeSpan.FromSeconds(5);

        public static Task<(JToken Data, JObject Meta)> Received(SxClient client, string route)
        {
            var received = new TaskCompletionSource<(JToken, JObject)>(TaskCreationOptions.RunContinuationsAsynchronously);
            client.OnMessage(route, (data, meta) => received.TrySetResult((data, meta)));
            return received.Task;
        }

        public static async Task<T> WithPatience<T>(Task<T> task)
        {
            if (await Task.WhenAny(task, Task.Delay(Patience)) != task) Assert.Fail("timed out waiting for result");
            return await task;
        }

        public static async Task WaitUntil(Func<bool> condition)
        {
            var deadline = DateTime.UtcNow + Patience;
            while (!condition())
            {
                if (DateTime.UtcNow >= deadline) Assert.Fail("timed out waiting for condition");
                await Task.Delay(10);
            }
        }
    }
}
