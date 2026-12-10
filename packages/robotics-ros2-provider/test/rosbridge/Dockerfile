# A small real ROS 2 robot for the live conformance test (src/ros2-rosbridge.docker.test.ts).
# It runs ROS 2 Jazzy with rosbridge (a WebSocket bridge into the ROS graph) and one rclpy node
# that publishes odometry, serves a battery service, runs a navigate action and serves an
# emergency-stop service. Build and run it:
#   docker build -t omega-ros2-rosbridge:jazzy packages/robotics-ros2-provider/test/rosbridge
#   docker run -d --name omega-ros2-robot -m 1g -e ROS_DOMAIN_ID=7 -p 127.0.0.1:59090:9090 omega-ros2-rosbridge:jazzy
FROM ros:jazzy-ros-base-noble

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ros-jazzy-rosbridge-server \
    ros-jazzy-example-interfaces \
  && rm -rf /var/lib/apt/lists/*

COPY robot_node.py /opt/omega/robot_node.py
COPY start.sh /opt/omega/start.sh
RUN chmod +x /opt/omega/start.sh

EXPOSE 9090
CMD ["/opt/omega/start.sh"]
