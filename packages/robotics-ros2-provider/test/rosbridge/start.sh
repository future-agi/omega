#!/bin/bash
# Start the robot node and rosbridge in the same ROS 2 domain.
set -e
source /opt/ros/jazzy/setup.bash
python3 /opt/omega/robot_node.py &
exec ros2 launch rosbridge_server rosbridge_websocket_launch.xml port:=9090 address:=0.0.0.0
