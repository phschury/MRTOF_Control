nhr-server: server.cpp
	$(CXX) -std=c++17 -Wall -Wextra -Wpedantic -O2 $< -o $@

.PHONY: test
test: nhr-server
	python3 test.py
