using System.Text.Json;
using ChessFighter.Core;
using Microsoft.JSInterop;

namespace ChessFighter.Web.Game.Platform;

/// <summary>One online game as stored on the server (see <c>docs/firestore.rules</c> and <c>wwwroot/js/online.js</c>).</summary>
public sealed class OnlineGameInfo
{
    public string Code { get; set; } = "";
    public string Host { get; set; } = "";
    public string Guest { get; set; } = "";
    public bool HostWhite { get; set; }
    /// <summary>The game's random seed, kept as text so no digit is lost on the way through JavaScript.</summary>
    public string Seed { get; set; } = "0";
    public string Status { get; set; } = "";
    public int Moves { get; set; }
    public string LastBy { get; set; } = "";
    public string Resigned { get; set; } = "";
    public int Rules { get; set; }
    public long Updated { get; set; }

    public bool IsOver => Status == "over";
    public bool Waiting => Guest == "";
    public Side SideOf(string uid) => (Host == uid) == HostWhite ? Side.White : Side.Black;

    /// <summary>Whose turn it probably is. A turn can take several actions, so this is a good guess rather than a promise.</summary>
    public bool MyTurn(string uid) => !IsOver && (Moves == 0 ? SideOf(uid) == Side.White : LastBy != uid);
}

public sealed class OnlineMove
{
    public int Idx { get; set; }
    public int K { get; set; }
    public int F { get; set; }
    public int T { get; set; }
    public int A { get; set; }
    public string By { get; set; } = "";

    public GameAction ToAction() => new GameAction((ActionKind)K, F, T, A);
}

public sealed class OnlineResult
{
    public bool Ok { get; set; }
    public string? Error { get; set; }
    public string? Uid { get; set; }
    public string? Code { get; set; }
    public OnlineGameInfo? Game { get; set; }
    public List<OnlineGameInfo>? Games { get; set; }
}

/// <summary>Friends-only online games. Thin wrapper over <c>wwwroot/js/online.js</c>; nothing here runs unless the Firebase config is filled in.</summary>
public sealed class OnlineService : IDisposable
{
    static readonly JsonSerializerOptions Json = new() { PropertyNameCaseInsensitive = true };

    readonly IJSRuntime js;
    DotNetObjectReference<OnlineService>? self;

    public OnlineService(IJSRuntime js) { this.js = js; }

    /// <summary>This phone's anonymous player id, once signed in.</summary>
    public string Uid { get; private set; } = "";

    /// <summary>The game document changed (a friend joined, someone resigned).</summary>
    public event Action<OnlineGameInfo>? GameChanged;
    /// <summary>The list of actions changed. Always the complete list, in order.</summary>
    public event Action<List<OnlineMove>>? MovesChanged;

    public async Task<bool> IsAvailableAsync()
    {
        try { return await js.InvokeAsync<bool>("pconline.available"); } catch { return false; }
    }

    async Task<OnlineResult> Call(string fn, params object?[] args)
    {
        try { return await js.InvokeAsync<OnlineResult>("pconline." + fn, args) ?? new OnlineResult { Error = "error" }; }
        catch (Exception ex) { return new OnlineResult { Ok = false, Error = ex.Message }; }
    }

    public async Task<OnlineResult> StartAsync()
    {
        var r = await Call("start");
        if (r.Ok && r.Uid != null) Uid = r.Uid;
        return r;
    }

    public Task<OnlineResult> CreateAsync() => Call("create");
    public Task<OnlineResult> JoinAsync(string code) => Call("join", code);
    public Task<OnlineResult> ListAsync() => Call("list");
    public Task<OnlineResult> ResignAsync(string code) => Call("resign", code);
    public Task<OnlineResult> MarkOverAsync(string code) => Call("markOver", code);

    public Task<OnlineResult> SendMoveAsync(string code, int idx, GameAction a) =>
        Call("sendMove", code, idx, (int)a.Kind, a.From, a.To, a.Aux);

    public async Task<OnlineResult> WatchAsync(string code)
    {
        self ??= DotNetObjectReference.Create(this);
        return await Call("watch", code, self);
    }

    public async Task UnwatchAsync()
    {
        try { await js.InvokeVoidAsync("pconline.unwatch"); } catch { }
    }

    [JSInvokable]
    public void OnGame(string json)
    {
        var g = JsonSerializer.Deserialize<OnlineGameInfo>(json, Json);
        if (g != null) GameChanged?.Invoke(g);
    }

    [JSInvokable]
    public void OnMoves(string json)
    {
        var list = JsonSerializer.Deserialize<List<OnlineMove>>(json, Json);
        if (list != null) MovesChanged?.Invoke(list);
    }

    public void Dispose() { self?.Dispose(); self = null; }
}
