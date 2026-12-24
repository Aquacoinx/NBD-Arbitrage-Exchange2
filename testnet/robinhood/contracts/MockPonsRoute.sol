// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IMockERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @notice Receipt/fee-attribution test adapter only; NOT the production Pons ABI or curve.
contract MockPonsRoute {
    address public immutable feeRecipient;
    uint16 public immutable feeBps;

    event PonsRouteExecuted(
        address indexed sender,
        address indexed tokenIn,
        address indexed tokenOut,
        address recipient,
        uint256 amountIn,
        uint256 grossAmountOut,
        uint256 feeAmount,
        uint256 netAmountOut
    );

    constructor(address feeRecipient_, uint16 feeBps_) {
        require(feeRecipient_ != address(0), "ZERO_FEE_RECIPIENT");
        require(feeBps_ <= 1000, "FEE_TOO_HIGH");
        feeRecipient = feeRecipient_;
        feeBps = feeBps_;
    }

    function executeRoute(
        address tokenIn,
        address tokenOut,
        address recipient,
        uint256 amountIn,
        uint256 grossAmountOut
    ) external {
        require(tokenIn != address(0) && tokenOut != address(0), "ZERO_TOKEN");
        require(recipient != address(0), "ZERO_RECIPIENT");
        require(tokenIn != tokenOut, "SAME_TOKEN");
        require(amountIn > 0 && grossAmountOut > 0, "ZERO_AMOUNT");
        require(IMockERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn), "INPUT_TRANSFER");
        uint256 feeAmount = grossAmountOut * feeBps / 10000;
        uint256 netAmountOut = grossAmountOut - feeAmount;
        require(IMockERC20(tokenOut).transfer(recipient, netAmountOut), "OUTPUT_TRANSFER");
        if (feeAmount > 0) require(IMockERC20(tokenOut).transfer(feeRecipient, feeAmount), "FEE_TRANSFER");
        emit PonsRouteExecuted(msg.sender, tokenIn, tokenOut, recipient, amountIn, grossAmountOut, feeAmount, netAmountOut);
    }
}
