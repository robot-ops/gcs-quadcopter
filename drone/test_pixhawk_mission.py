import unittest
from unittest.mock import patch

from drone import pixhawk_bridge


class FakeMav:
    def __init__(self):
        self.calls = []

    def mission_clear_all_send(self, *args):
        self.calls.append(("clear", args))

    def mission_count_send(self, *args):
        self.calls.append(("count", args))


class FakeMaster:
    target_system = 1
    target_component = 1

    def __init__(self):
        self.mav = FakeMav()


class MissionUploadTests(unittest.TestCase):
    def setUp(self):
        self.master = FakeMaster()
        pixhawk_bridge.shared_context.update({
            "uploading_mission": False,
            "mission_upload_phase": None,
            "mission_upload_started_at": None,
            "pending_waypoints": [],
        })
        self.log_patcher = patch.object(pixhawk_bridge, "queue_web_log")
        self.queue_log = self.log_patcher.start()
        self.addCleanup(self.log_patcher.stop)

    def test_waits_for_clear_ack_before_sending_mission_count(self):
        waypoints = [{"lat": -6.2, "lng": 106.8, "alt": 15}]
        pixhawk_bridge.start_mission_upload(self.master, waypoints)

        self.assertEqual(pixhawk_bridge.shared_context["mission_upload_phase"], "clearing")
        self.assertEqual([call[0] for call in self.master.mav.calls], ["clear"])

        pixhawk_bridge.handle_mission_ack(
            self.master,
            type("Ack", (), {"type": pixhawk_bridge.mavutil.mavlink.MAV_MISSION_ACCEPTED})()
        )

        self.assertEqual(pixhawk_bridge.shared_context["mission_upload_phase"], "uploading")
        self.assertEqual(self.master.mav.calls[-1][0], "count")
        self.assertEqual(self.master.mav.calls[-1][1][2], len(waypoints) + 1)
        self.assertFalse(any("Mission Loaded Successfully" in call.args[0] for call in self.queue_log.call_args_list))

    def test_reports_success_only_after_mission_upload_ack(self):
        pixhawk_bridge.shared_context.update({
            "uploading_mission": True,
            "mission_upload_phase": "uploading",
            "pending_waypoints": [{"lat": -6.2, "lng": 106.8, "alt": 15}],
        })

        pixhawk_bridge.handle_mission_ack(
            self.master,
            type("Ack", (), {"type": pixhawk_bridge.mavutil.mavlink.MAV_MISSION_ACCEPTED})()
        )

        self.assertFalse(pixhawk_bridge.shared_context["uploading_mission"])
        self.assertIsNone(pixhawk_bridge.shared_context["mission_upload_phase"])
        self.queue_log.assert_called_with(
            "[PIXHAWK] Mission Loaded Successfully (1 Waypoints)",
            "info",
            mission_upload_status="success"
        )

    def test_reports_clear_rejection_as_upload_failure(self):
        pixhawk_bridge.shared_context.update({
            "uploading_mission": True,
            "mission_upload_phase": "clearing",
            "pending_waypoints": [{"lat": -6.2, "lng": 106.8, "alt": 15}],
        })

        pixhawk_bridge.handle_mission_ack(
            self.master,
            type("Ack", (), {"type": pixhawk_bridge.mavutil.mavlink.MAV_MISSION_ERROR})()
        )

        self.assertFalse(pixhawk_bridge.shared_context["uploading_mission"])
        self.assertIsNone(pixhawk_bridge.shared_context["mission_upload_phase"])
        self.queue_log.assert_called_with(
            "[PIXHAWK] Mission clear rejected (ACK: 1).",
            "warn",
            mission_upload_status="error"
        )
