using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text.Json;
using cAlgo.API;

namespace cAlgo
{
    /// <summary>
    /// ARES Zones : trace AUTOMATIQUEMENT sur le graphique cTrader ce que le robot voit.
    ///  - zones OB M5 (rectangle) + ligne de cassure (BOS)
    ///  - zone d'entrée (OB M1) + lignes ENTRY / SL / TP1 / TP2 du setup ou du trade en cours
    /// Les données viennent du serveur du robot : GET /api/smc/chart  (en-tête Authorization: Bearer MENTOR_API_KEY).
    /// Installation : cTrader > Automate > Indicators > New > coller ce code > Build > ajouter sur le graphique XAUUSD.
    /// </summary>
    [Indicator(IsOverlay = true, AccessRights = AccessRights.None, TimeZone = TimeZones.UTC)]
    public class AresZones : Indicator
    {
        [Parameter("Server URL", DefaultValue = "https://VOTRE-APP.onrender.com")]
        public string ServerUrl { get; set; }

        [Parameter("API Key (MENTOR_API_KEY)", DefaultValue = "")]
        public string ApiKey { get; set; }

        [Parameter("Refresh (s)", DefaultValue = 5, MinValue = 2, MaxValue = 60)]
        public int RefreshSec { get; set; }

        private const string P = "ARES_";
        private readonly HashSet<string> _drawn = new HashSet<string>();
        private bool _busy;

        protected override void Initialize()
        {
            Timer.Start(TimeSpan.FromSeconds(RefreshSec));
            Fetch();
        }

        public override void Calculate(int index) { }

        protected override void OnTimer()
        {
            Fetch();
        }

        private void Fetch()
        {
            if (_busy) return;
            if (string.IsNullOrWhiteSpace(ApiKey) || string.IsNullOrWhiteSpace(ServerUrl))
            {
                Status("ARES : renseigner Server URL et API Key");
                return;
            }
            _busy = true;
            try
            {
                var url = ServerUrl.TrimEnd('/') + "/api/smc/chart?symbol=" + Uri.EscapeDataString(SymbolName);
                var req = new HttpRequest(new Uri(url));
                req.Headers.Add("Authorization", "Bearer " + ApiKey);
                Http.SendAsync(req, resp => BeginInvokeOnMainThread(() => { _busy = false; Handle(resp); }));
            }
            catch (Exception ex)
            {
                _busy = false;
                Status("ARES : erreur " + ex.Message);
            }
        }

        private void Handle(HttpResponse resp)
        {
            if (resp == null || !resp.IsSuccessful || string.IsNullOrEmpty(resp.Body))
            {
                Status("ARES : serveur injoignable (code " + (resp == null ? 0 : resp.StatusCode) + ")");
                return;
            }
            try
            {
                using (var doc = JsonDocument.Parse(resp.Body))
                {
                    var root = doc.RootElement;
                    if (!Bool(root, "ok")) { Status("ARES : " + Str(root, "error")); return; }
                    var keep = new HashSet<string>();
                    var maxAgeH = Num(root, "maxAgeH", 4);

                    // ---------- zones OB M5 + cassure ----------
                    if (root.TryGetProperty("zones", out var zones) && zones.ValueKind == JsonValueKind.Array)
                    {
                        foreach (var z in zones.EnumerateArray())
                        {
                            var buy = Str(z, "dir") == "BUY";
                            var done = Bool(z, "done");
                            var touched = Bool(z, "touched");
                            var bosT = (long)Num(z, "bosT", 0);
                            var obT = T((long)Num(z, "obT", bosT));
                            var end = T(bosT).AddHours(maxAgeH);
                            var lo = Num(z, "lo", 0);
                            var hi = Num(z, "hi", 0);
                            var lvl = Num(z, "level", 0);
                            var col = done ? Color.FromArgb(40, 150, 150, 150)
                                : buy ? Color.FromArgb(55, 0, 170, 90) : Color.FromArgb(55, 220, 50, 50);
                            var line = done ? Color.Gray : buy ? Color.LimeGreen : Color.Tomato;

                            var n1 = P + "OB_" + bosT;
                            var r = Chart.DrawRectangle(n1, obT, hi, end, lo, line);
                            r.IsFilled = true;
                            r.Color = col;
                            keep.Add(n1);

                            var n2 = P + "OBT_" + bosT;
                            var txt = "OB M5 " + (buy ? "BUY" : "SELL") + (done ? " · tradé" : touched ? " · touché" : " · non touché");
                            Chart.DrawText(n2, txt, obT, buy ? lo : hi, line);
                            keep.Add(n2);

                            var n3 = P + "BOS_" + bosT;
                            Chart.DrawTrendLine(n3, T((long)Num(z, "tSh", bosT)), lvl, T(bosT), lvl, line, 1, LineStyle.Dots);
                            keep.Add(n3);

                            var n4 = P + "BOST_" + bosT;
                            Chart.DrawText(n4, "BOS", T(bosT), lvl, line);
                            keep.Add(n4);
                        }
                    }

                    // ---------- setup (plan) ou trade en cours : zone d'entrée + ENTRY / SL / TP1 / TP2 ----------
                    JsonElement src = default;
                    var isTrade = false;
                    if (root.TryGetProperty("trade", out var tr) && tr.ValueKind == JsonValueKind.Object) { src = tr; isTrade = true; }
                    else if (root.TryGetProperty("plan", out var pl) && pl.ValueKind == JsonValueKind.Object) { src = pl; }

                    if (src.ValueKind == JsonValueKind.Object)
                    {
                        var buy = Str(src, "dir") == "BUY";
                        var tag = isTrade ? "TRADE" : "SETUP";
                        var t0 = Bars.Count > 0 ? Bars.OpenTimes[Bars.Count - 1].AddMinutes(-30) : Server.Time.AddMinutes(-30);
                        var t1 = t0.AddHours(3);

                        if (src.TryGetProperty("ob1", out var ob) && ob.ValueKind == JsonValueKind.Object)
                        {
                            var nz = P + "ENTRYZONE";
                            var rz = Chart.DrawRectangle(nz, t0, Num(ob, "hi", 0), t1, Num(ob, "lo", 0), Color.Gold);
                            rz.IsFilled = true;
                            rz.Color = Color.FromArgb(70, 255, 200, 0);
                            keep.Add(nz);
                            var nzt = P + "ENTRYZONET";
                            Chart.DrawText(nzt, "ZONE ENTRÉE (OB M1)", t0, Num(ob, "hi", 0), Color.Gold);
                            keep.Add(nzt);
                        }

                        Level(keep, "ENTRY", tag + " " + (buy ? "BUY" : "SELL") + " ENTRY", Num(src, "entry", 0), t0, t1, Color.DodgerBlue);
                        Level(keep, "SL", "SL", Num(src, "sl", 0), t0, t1, Color.Red);
                        Level(keep, "TP1", "TP1", Num(src, "tp1", 0), t0, t1, Color.LimeGreen);
                        Level(keep, "TP2", "TP2", Num(src, "tp", 0), t0, t1, Color.Green);
                    }

                    // ---------- nettoyage des objets disparus ----------
                    foreach (var old in new List<string>(_drawn))
                        if (!keep.Contains(old)) Chart.RemoveObject(old);
                    _drawn.Clear();
                    foreach (var k in keep) _drawn.Add(k);

                    Status("ARES · " + Str(root, "state") + (Bool(root, "active") ? " · ROBOT ACTIF" : " · robot arrêté"));
                }
            }
            catch (Exception ex)
            {
                Status("ARES : lecture impossible (" + ex.Message + ")");
            }
        }

        private void Level(HashSet<string> keep, string id, string label, double y, DateTime t0, DateTime t1, Color c)
        {
            if (y <= 0) return;
            var n = P + "L_" + id;
            Chart.DrawTrendLine(n, t0, y, t1, y, c, 2, LineStyle.Solid);
            keep.Add(n);
            var nt = P + "LT_" + id;
            Chart.DrawText(nt, label + " " + y.ToString("0.00", CultureInfo.InvariantCulture), t0, y, c);
            keep.Add(nt);
        }

        private void Status(string text)
        {
            Chart.DrawStaticText(P + "STATUS", text, VerticalAlignment.Top, HorizontalAlignment.Left, Color.Silver);
        }

        private static DateTime T(long ms)
        {
            return DateTimeOffset.FromUnixTimeMilliseconds(ms).UtcDateTime;
        }

        private static double Num(JsonElement e, string name, double def)
        {
            return e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetDouble() : def;
        }

        private static string Str(JsonElement e, string name)
        {
            return e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : "";
        }

        private static bool Bool(JsonElement e, string name)
        {
            return e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.True;
        }
    }
}
