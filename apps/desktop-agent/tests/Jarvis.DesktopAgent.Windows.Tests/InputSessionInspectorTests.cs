// ---------------------------------------------------------------------------
// Phase 19.6 — the decisions behind the kill switch, the session monitor and
// the window inspector, tested without any input.
//
//   * InputClassifier is the logic of the two low-level hooks, fed key and
//     button events as plain values. No hook is installed and nothing is sent.
//   * SessionMonitor is driven by window messages posted to its own hidden
//     message-only window — a message to a window this test owns, not input.
//   * DesktopInspector.Classify is the two refusals (elevated, protected) from
//     facts alone.
//
// Nothing here calls SendInput, installs a hook, or touches another window.
// ---------------------------------------------------------------------------

using System.Runtime.InteropServices;
using Jarvis.DesktopAgent.Core;
using Jarvis.DesktopAgent.Windows;
using Microsoft.Win32;
using Xunit;
using static Jarvis.DesktopAgent.Windows.NativeMethods;

namespace Jarvis.DesktopAgent.Windows.Tests;

public class Win32ConstantTests
{
    // The hooks compare against these. A wrong value would not fail to build:
    // it would quietly treat injected input as physical.
    [Fact]
    public void The_flags_and_messages_the_hooks_compare_against_are_the_documented_win32_values()
    {
        Assert.Equal(0x10u, LLKHF_INJECTED);
        Assert.Equal(0x02u, LLKHF_LOWER_IL_INJECTED);
        Assert.Equal(0x01u, LLMHF_INJECTED);
        Assert.Equal(0x02u, LLMHF_LOWER_IL_INJECTED);
        Assert.Equal(0x0100, WM_KEYDOWN);
        Assert.Equal(0x0101, WM_KEYUP);
        Assert.Equal(0x0104, WM_SYSKEYDOWN);
        Assert.Equal(0x0105, WM_SYSKEYUP);
        Assert.Equal(0x0201, WM_LBUTTONDOWN);
        Assert.Equal(0x0204, WM_RBUTTONDOWN);
        Assert.Equal(0x0207, WM_MBUTTONDOWN);
        Assert.Equal(0x02B1, WM_WTSSESSION_CHANGE);
        Assert.Equal(7, WTS_SESSION_LOCK);
        Assert.Equal(8, WTS_SESSION_UNLOCK);
        Assert.Equal(6, WTS_SESSION_LOGOFF);
    }
}

public class InputClassifierTests
{
    private const uint Ctrl = 0x11, Alt = 0x12, Shift = 0x10, F12 = 0x7B, LCtrl = 0xA2, RAlt = 0xA5, RShift = 0xA1, KeyA = 0x41;
    private const uint Physical = 0;
    private const int WM_MOUSEMOVE = 0x0200, WM_MOUSEWHEEL = 0x020A, WM_LBUTTONUP = 0x0202;

    private int kills;
    private readonly InputClassifier input;

    public InputClassifierTests() => input = new InputClassifier(() => kills++);

    private void Down(uint vk, uint flags = Physical) => input.Keyboard(vk, flags, WM_KEYDOWN);
    private void Up(uint vk, uint flags = Physical) => input.Keyboard(vk, flags, WM_KEYUP);

    private void HoldModifiers(uint flags = Physical)
    {
        Down(Ctrl, flags);
        Down(Alt, flags);
        Down(Shift, flags);
    }

    // ---- the kill switch ---------------------------------------------------

    [Fact]
    public void Ctrl_alt_shift_f12_on_a_real_keyboard_ends_control_once()
    {
        HoldModifiers();
        Down(F12);
        Assert.Equal(1, kills);
    }

    [Fact]
    public void The_left_and_right_modifier_keys_count_as_the_modifiers()
    {
        Down(LCtrl);
        Down(RAlt);
        Down(RShift);
        Down(F12);
        Assert.Equal(1, kills);
    }

    [Fact]
    public void Alt_held_makes_f12_a_system_key_and_it_still_ends_control()
    {
        Down(Ctrl);
        Down(Shift);
        input.Keyboard(Alt, Physical, 0x0104); // WM_SYSKEYDOWN
        input.Keyboard(F12, Physical, 0x0104);
        Assert.Equal(1, kills);
    }

    [Theory]
    [InlineData(Ctrl)]
    [InlineData(Alt)]
    [InlineData(Shift)]
    public void Without_any_one_of_the_three_modifiers_f12_does_nothing(uint missing)
    {
        foreach (var modifier in new[] { Ctrl, Alt, Shift })
            if (modifier != missing) Down(modifier);
        Down(F12);
        Assert.Equal(0, kills);
    }

    [Fact]
    public void F12_alone_and_other_keys_with_all_modifiers_do_nothing()
    {
        Down(F12);
        HoldModifiers();
        Down(KeyA);
        Up(F12);
        Assert.Equal(0, kills);
    }

    [Fact]
    public void Letting_go_of_a_modifier_takes_it_out_of_the_chord()
    {
        HoldModifiers();
        Up(Alt);
        Down(F12);
        Assert.Equal(0, kills);
    }

    [Fact]
    public void Only_the_press_of_f12_ends_control_not_its_release()
    {
        HoldModifiers();
        Up(F12);
        Assert.Equal(0, kills);
    }

    // ---- injected input never counts --------------------------------------

    [Theory]
    [InlineData(LLKHF_INJECTED)]
    [InlineData(LLKHF_LOWER_IL_INJECTED)]
    [InlineData(LLKHF_INJECTED | LLKHF_LOWER_IL_INJECTED)]
    public void An_injected_f12_never_ends_control_even_with_real_modifiers(uint injected)
    {
        HoldModifiers();
        Down(F12, injected);
        Assert.Equal(0, kills);
    }

    [Theory]
    [InlineData(Ctrl)]
    [InlineData(Alt)]
    [InlineData(Shift)]
    public void An_injected_modifier_never_completes_the_chord(uint injectedModifier)
    {
        foreach (var modifier in new[] { Ctrl, Alt, Shift })
            Down(modifier, modifier == injectedModifier ? LLKHF_INJECTED : Physical);
        Down(F12);
        Assert.Equal(0, kills);
    }

    [Fact]
    public void A_fully_injected_chord_never_ends_control()
    {
        HoldModifiers(LLKHF_INJECTED);
        Down(F12, LLKHF_INJECTED);
        Assert.Equal(0, kills);
    }

    [Fact]
    public void Injected_key_releases_cannot_stop_a_person_from_pressing_the_chord()
    {
        HoldModifiers();
        Up(Ctrl, LLKHF_INJECTED);
        Up(Alt, LLKHF_LOWER_IL_INJECTED);
        Up(Shift, LLKHF_INJECTED);
        Down(F12);
        Assert.Equal(1, kills);
    }

    // ---- physical or injected: what consent may rely on -------------------

    [Fact]
    public void Nothing_is_physical_before_any_input()
    {
        Assert.False(input.LastWasPhysical);
    }

    [Fact]
    public void A_physical_key_press_is_physical_and_an_injected_one_is_not()
    {
        Down(KeyA);
        Assert.True(input.LastWasPhysical);
        Down(KeyA, LLKHF_INJECTED);
        Assert.False(input.LastWasPhysical);
        Down(KeyA, LLKHF_LOWER_IL_INJECTED);
        Assert.False(input.LastWasPhysical);
        Down(KeyA);
        Assert.True(input.LastWasPhysical);
    }

    [Fact]
    public void A_key_release_does_not_change_whether_the_last_press_was_physical()
    {
        Down(KeyA, LLKHF_INJECTED);
        Up(KeyA);
        Assert.False(input.LastWasPhysical);
        Down(KeyA);
        Up(KeyA, LLKHF_INJECTED);
        Assert.True(input.LastWasPhysical);
    }

    [Theory]
    [InlineData(WM_LBUTTONDOWN)]
    [InlineData(WM_RBUTTONDOWN)]
    [InlineData(WM_MBUTTONDOWN)]
    public void A_physical_button_press_is_physical_and_an_injected_one_is_not(int button)
    {
        input.Mouse(0, button);
        Assert.True(input.LastWasPhysical);
        input.Mouse(LLMHF_INJECTED, button);
        Assert.False(input.LastWasPhysical);
        input.Mouse(0, button);
        input.Mouse(LLMHF_LOWER_IL_INJECTED, button);
        Assert.False(input.LastWasPhysical);
    }

    [Theory]
    [InlineData(WM_MOUSEMOVE)]
    [InlineData(WM_MOUSEWHEEL)]
    [InlineData(WM_LBUTTONUP)]
    public void Mouse_movement_wheel_and_releases_say_nothing_about_consent(int message)
    {
        input.Mouse(LLMHF_INJECTED, WM_LBUTTONDOWN);
        input.Mouse(0, message);
        Assert.False(input.LastWasPhysical);
        input.Mouse(0, WM_LBUTTONDOWN);
        input.Mouse(LLMHF_INJECTED, message);
        Assert.True(input.LastWasPhysical);
    }

    [Fact]
    public void An_injected_press_after_a_physical_one_withdraws_it_whichever_device_it_came_from()
    {
        Down(KeyA);
        input.Mouse(LLMHF_INJECTED, WM_LBUTTONDOWN);
        Assert.False(input.LastWasPhysical);
        input.Mouse(0, WM_RBUTTONDOWN);
        Down(KeyA, LLKHF_INJECTED);
        Assert.False(input.LastWasPhysical);
    }
}

public sealed class SessionMonitorTests : IDisposable
{
    private sealed class FixedClock : IClock
    {
        public long NowMs => 1_800_000_000_000;
    }

    [DllImport("user32.dll", EntryPoint = "SendMessageW")]
    [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
#pragma warning disable SYSLIB1054 // the test project allows no unsafe code, which LibraryImport needs
    private static extern nint SendMessage(nint window, int message, nint wParam, nint lParam);
#pragma warning restore SYSLIB1054

    private readonly GrantManager grants = new(new FixedClock());
    private readonly SessionMonitor monitor;
    private readonly List<string> endedFor = [];

    public SessionMonitorTests()
    {
        grants.Ended += (_, reason) => endedFor.Add(reason);
        monitor = new SessionMonitor(grants);
    }

    public void Dispose()
    {
        monitor.Dispose();
        grants.Dispose();
    }

    private void Allow() => Assert.True(grants.Activate(grants.Prepare([ProtocolConstants.Click], 15, new string('0', 64)), null));

    private void Notify(int code) => SendMessage(monitor.Handle, WM_WTSSESSION_CHANGE, code, 0);

    [Fact]
    public void Locking_the_session_ends_the_grant_at_once_and_the_computer_counts_as_locked()
    {
        Allow();
        Notify(WTS_SESSION_LOCK);
        Assert.Null(grants.Active);
        Assert.Equal(["lock"], endedFor);
        Assert.True(monitor.IsLocked);
    }

    [Fact]
    public void Signing_out_ends_the_grant_with_its_own_reason()
    {
        Allow();
        Notify(WTS_SESSION_LOGOFF);
        Assert.Null(grants.Active);
        Assert.Equal(["sign-out"], endedFor);
        Assert.True(monitor.IsLocked);
    }

    [Fact]
    public void Unlocking_never_starts_or_revives_a_grant()
    {
        Allow();
        Notify(WTS_SESSION_LOCK);
        Notify(WTS_SESSION_UNLOCK);
        Assert.Null(grants.Active);
        Assert.Equal(["lock"], endedFor);
    }

    [Fact]
    public void Unlocking_ends_nothing_that_is_running()
    {
        Allow();
        Notify(WTS_SESSION_UNLOCK);
        Assert.NotNull(grants.Active);
        Assert.Empty(endedFor);
    }

    [Theory]
    [InlineData(0x1)] // WTS_CONSOLE_CONNECT
    [InlineData(0x5)] // WTS_SESSION_LOGON
    [InlineData(0x9)] // WTS_SESSION_REMOTE_CONTROL
    public void Other_session_changes_leave_a_grant_alone(int code)
    {
        Allow();
        Notify(code);
        Assert.NotNull(grants.Active);
        Assert.Empty(endedFor);
    }

    [Fact]
    public void A_message_that_is_not_a_session_change_leaves_a_grant_alone()
    {
        Allow();
        SendMessage(monitor.Handle, 0x0000 /* WM_NULL */, 0, 0);
        SendMessage(monitor.Handle, 0x0400 /* WM_USER */, WTS_SESSION_LOCK, 0);
        Assert.NotNull(grants.Active);
        Assert.Empty(endedFor);
    }

    [Fact]
    public void Locking_with_no_grant_is_harmless_and_raises_nothing()
    {
        Notify(WTS_SESSION_LOCK);
        Assert.Empty(endedFor);
        Assert.True(monitor.IsLocked);
    }

    [Theory]
    [InlineData(SessionEndReasons.Logoff, "sign-out")]
    [InlineData(SessionEndReasons.SystemShutdown, "shutdown")]
    public void Windows_ending_the_session_ends_the_grant_with_the_matching_reason(SessionEndReasons why, string reason)
    {
        Allow();
        monitor.OnSessionEnding(null, new SessionEndingEventArgs(why));
        Assert.Null(grants.Active);
        Assert.Equal([reason], endedFor);
        Assert.True(monitor.IsLocked);
    }

    [Fact]
    public void Disposing_destroys_the_hidden_window_and_can_be_done_twice()
    {
        Assert.NotEqual(0, monitor.Handle);
        monitor.Dispose();
        Assert.Equal(0, monitor.Handle);
        monitor.Dispose();
    }
}

public class WindowClassificationTests
{
    private const uint Own = 5000, Other = 6000;
    private const int Medium = 0x2000, High = 0x3000, System = 0x4000, Low = 0x1000;

    private static (bool Elevated, bool Protected) Classify(string? program, int? integrity, uint pid = Other, int? own = Medium) =>
        DesktopInspector.Classify(pid, program, integrity, Own, own);

    // ---- fail closed: the agent's own level, and values that are no level --

    [Theory]
    [InlineData(Low)]
    [InlineData(Medium)]
    [InlineData(High)]
    [InlineData(System)]
    public void With_its_own_level_unreadable_the_agent_treats_every_window_as_elevated(int integrity)
    {
        Assert.True(Classify("notepad.exe", integrity, own: null).Elevated);
    }

    [Theory]
    [InlineData(-1)]
    [InlineData(int.MinValue)]
    public void A_negative_value_is_no_level_for_the_window_or_for_the_agent(int invalid)
    {
        Assert.True(Classify("notepad.exe", invalid).Elevated);
        Assert.True(Classify("notepad.exe", Medium, own: invalid).Elevated);
    }

    [Theory]
    [InlineData(0, false)]            // untrusted: a real level, below the agent
    [InlineData(Medium - 1, false)]
    [InlineData(Medium, false)]
    [InlineData(Medium + 1, true)]
    [InlineData(0x2100, true)]        // medium plus
    [InlineData(High - 1, true)]
    [InlineData(High, true)]
    [InlineData(int.MaxValue, true)]
    public void The_boundary_is_the_agents_own_level(int integrity, bool elevated)
    {
        Assert.Equal(elevated, Classify("notepad.exe", integrity).Elevated);
    }

    [Theory]
    [InlineData(High, High)]
    [InlineData(High, System)]
    [InlineData(System, System)]
    [InlineData(High, int.MaxValue)]
    public void An_administrator_window_is_refused_even_to_an_agent_running_that_high(int window, int own)
    {
        Assert.True(Classify("regedit.exe", window, own: own).Elevated);
    }

    // ---- the agent never runs as administrator ----------------------------

    [Theory]
    [InlineData(0)]
    [InlineData(Low)]
    [InlineData(Medium)]
    [InlineData(High - 1)]
    public void The_agent_runs_below_administrator(int own)
    {
        Assert.Null(Platform.PrivilegeRefusal(own));
    }

    [Theory]
    [InlineData(High)]
    [InlineData(System)]
    [InlineData(-1)]
    [InlineData(null)]
    public void The_agent_refuses_to_run_as_administrator_or_without_knowing_its_rights(int? own)
    {
        Assert.NotNull(Platform.PrivilegeRefusal(own));
    }

    [Fact]
    public void An_ordinary_window_at_the_agents_own_level_is_neither_elevated_nor_protected()
    {
        Assert.Equal((false, false), Classify("notepad.exe", Medium));
    }

    [Theory]
    [InlineData(Low)]
    [InlineData(Medium)]
    public void A_window_at_or_below_the_agents_level_is_not_elevated(int integrity)
    {
        Assert.False(Classify("notepad.exe", integrity).Elevated);
    }

    [Theory]
    [InlineData(High)]
    [InlineData(System)]
    public void A_window_above_the_agents_level_is_elevated(int integrity)
    {
        Assert.True(Classify("regedit.exe", integrity).Elevated);
    }

    [Fact]
    public void A_window_whose_level_cannot_be_read_is_treated_as_elevated()
    {
        Assert.True(Classify("notepad.exe", null).Elevated);
    }

    [Fact]
    public void The_agents_own_process_is_protected_whatever_its_name_or_level()
    {
        Assert.True(Classify("notepad.exe", Medium, pid: Own).Protected);
        Assert.True(Classify("Jarvis.DesktopAgent.exe", Low, pid: Own).Protected);
    }

    [Fact]
    public void A_window_whose_program_cannot_be_named_is_protected()
    {
        Assert.True(Classify(null, Medium).Protected);
    }

    [Theory]
    [InlineData("CredentialUIBroker.exe")]
    [InlineData("consent.exe")]
    [InlineData("LogonUI.exe")]
    [InlineData("LockApp.exe")]
    [InlineData("UserAccountBroker.exe")]
    public void The_systems_credential_and_consent_prompts_are_protected(string program)
    {
        Assert.True(Classify(program, Medium).Protected);
    }

    [Theory]
    [InlineData("consent.EXE")]
    [InlineData("CONSENT.exe")]
    [InlineData("logonui.exe")]
    [InlineData("credentialuibroker.exe")]
    public void The_prompt_names_match_whatever_the_case(string program)
    {
        Assert.True(Classify(program, Medium).Protected);
    }

    [Theory]
    [InlineData("consent.exe.txt")]
    [InlineData("myconsent.exe")]
    [InlineData("explorer.exe")]
    public void Only_the_exact_prompt_programs_are_protected(string program)
    {
        Assert.False(Classify(program, Medium).Protected);
    }

    [Fact]
    public void A_protected_prompt_is_protected_even_when_it_is_not_elevated_and_the_two_refusals_are_independent()
    {
        Assert.Equal((false, true), Classify("consent.exe", Medium));
        Assert.Equal((true, false), Classify("regedit.exe", High));
        Assert.Equal((true, true), Classify("consent.exe", System));
    }
}
