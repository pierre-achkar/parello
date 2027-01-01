public enum ReadyNotice {
    public static func body(for what: String) -> String? {
        switch what {
        case "local-ai": return "Local AI is ready."
        case "speech": return "The speech model is ready. You can dictate and record now."
        default: return nil
        }
    }
}
